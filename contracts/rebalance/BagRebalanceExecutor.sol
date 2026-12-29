// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {IERC20Metadata} from '@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol';
import {SafeERC20} from '@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {EIP712} from '@openzeppelin/contracts/utils/cryptography/EIP712.sol';
import {SignatureChecker} from '@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol';
import {Math} from '@openzeppelin/contracts/utils/math/Math.sol';
import {BagBinding} from '../dca/BagBinding.sol';
import {IDcaSwapAdapter} from '../dca/IDcaSwapAdapter.sol';
import {PriceFeed} from '../dca/PriceFeed.sol';

/// @title BagRebalanceExecutor
/// @notice Non-custodial automatic rebalancing of one BAG position. The owner signs ONE EIP-712
/// `RebalanceAuthorization` and approves this contract for the basket tokens; the tokens stay in the owner's wallet.
/// A run sells what is overweight into the hub stablecoin and buys what is underweight, straight into the owner's
/// wallet, in one transaction.
///
/// The keeper proposes the trades; this contract judges the RESULT, at the owner's price feeds:
///  - the position must have drifted at least `minDriftBps` before the run;
///  - every sold token was overweight and every bought token underweight, and none ends on the other side of its
///    target, so a run only ever moves the position toward it;
///  - the value the run lost (price impact, pool fees, bad pools) must be at most `maxCostBps` of the value it put
///    back in place: a rebalance that is not worth its cost reverts;
///  - the value sold stays within the signed amount per run and in total, inside the signed period, at most once per
///    cooldown.
///
/// TRUST BOUNDARY. No owner, admin, pause, upgrade or fee. A keeper chooses when and what to trade inside those
/// limits; the most it can take from the owner over the whole authorization is `maxCostBps` of `maxTotalUsd`. The
/// price feeds are trusted: every asset needs one, and a stale or invalid one stops the run. The hub token is never
/// valued: it only passes through, and what is not spent makes the run fail. NOT AUDITED.
contract BagRebalanceExecutor is EIP712, ReentrancyGuard, BagBinding {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    /// @notice One asset of the BAG (its registered row) and its token/USD Chainlink feed.
    /// @param reserveRaw What the wallet holds of this token outside the position: never counted, never sold.
    struct ManagedAsset {
        address asset;
        string symbol;
        uint16 weightBps;
        uint8 decimals;
        address priceFeed;
        uint256 reserveRaw;
    }

    /// @notice USD amounts have 18 decimals.
    struct Limits {
        uint256 maxPerRunUsd;
        uint256 maxTotalUsd;
        uint32 maxRuns;
        uint64 startsAt;
        uint64 expiresAt;
        uint64 cooldownSeconds;
        uint16 minDriftBps;
        uint16 maxCostBps;
        uint32 maxAgeSeconds;
    }

    struct Route {
        address adapter;
        address swapRouter;
    }

    struct RebalanceAuthorization {
        address owner;
        address hubToken;
        address allowedCaller;
        BagRef bag;
        ManagedAsset[] assets;
        Limits limits;
        Route route;
        uint256 nonce;
    }

    /// @notice One swap proposed by the keeper. For a sale `amount` is raw units of the asset; for a purchase it is
    /// the share of the hub proceeds in bps (the last purchase takes the remainder).
    struct Trade {
        uint256 assetIndex;
        uint256 amount;
        uint256 minOut;
        bytes route;
    }

    struct RunParams {
        bytes32 authorizationId;
        uint64 deadline;
        Trade[] sells;
        Trade[] buys;
    }

    struct RunState {
        uint32 runs;
        uint64 lastRunAt;
        bool revoked;
        uint256 soldUsd;
    }

    /// @dev The position at the feeds' prices. `gap[i]` = value − target value: positive is overweight.
    struct Position {
        uint256 nav;
        uint256[] value;
        int256[] gap;
        uint256 maxDriftBps;
        uint256 misplaced;
    }

    // ------------------------------------------------------------- constants

    bytes32 public constant MANAGED_ASSET_TYPEHASH =
        keccak256('ManagedAsset(address asset,string symbol,uint16 weightBps,uint8 decimals,address priceFeed,uint256 reserveRaw)');
    bytes32 public constant LIMITS_TYPEHASH =
        keccak256(
            'Limits(uint256 maxPerRunUsd,uint256 maxTotalUsd,uint32 maxRuns,uint64 startsAt,uint64 expiresAt,uint64 cooldownSeconds,uint16 minDriftBps,uint16 maxCostBps,uint32 maxAgeSeconds)'
        );
    bytes32 public constant ROUTE_TYPEHASH = keccak256('Route(address adapter,address swapRouter)');
    bytes32 public constant AUTHORIZATION_TYPEHASH =
        keccak256(
            'RebalanceAuthorization(address owner,address hubToken,address allowedCaller,BagRef bag,ManagedAsset[] assets,Limits limits,Route route,uint256 nonce)'
            'BagRef(bytes32 bagId,uint256 bagVersion,bytes32 compositionHash,bytes32 definitionHash,bytes32 strategyId,uint32 strategyVersion)'
            'Limits(uint256 maxPerRunUsd,uint256 maxTotalUsd,uint32 maxRuns,uint64 startsAt,uint64 expiresAt,uint64 cooldownSeconds,uint16 minDriftBps,uint16 maxCostBps,uint32 maxAgeSeconds)'
            'ManagedAsset(address asset,string symbol,uint16 weightBps,uint8 decimals,address priceFeed,uint256 reserveRaw)'
            'Route(address adapter,address swapRouter)'
        );
    bytes32 public constant REVOCATION_TYPEHASH = keccak256('Revocation(address owner,bytes32 authorizationId)');

    uint256 public constant MAX_ASSETS = 10;
    /// @notice Token decimals above this are refused.
    uint256 public constant MAX_DECIMALS = 36;
    /// @notice The highest cost an owner can accept, of the value put back in place.
    uint256 public constant MAX_COST_BPS = 1_000;
    uint256 private constant TOTAL_BPS = 10_000;

    IDcaSwapAdapter public immutable adapter;
    /// @notice `adapter.swapRouter()` read at deployment.
    address public immutable swapRouter;

    mapping(address owner => mapping(bytes32 authorizationId => RunState)) private _state;

    // ------------------------------------------------------------- events

    event Rebalanced(
        address indexed owner,
        bytes32 indexed authorizationId,
        uint256 indexed executionIndex,
        uint256 soldUsd,
        uint256 correctedUsd,
        uint256 costUsd,
        uint256 driftBeforeBps,
        uint256 driftAfterBps
    );
    event AssetSold(address indexed owner, bytes32 indexed authorizationId, address indexed token, uint256 amountIn, uint256 hubReceived);
    event AssetBought(address indexed owner, bytes32 indexed authorizationId, address indexed token, uint256 hubSpent, uint256 received);
    event AuthorizationRevoked(address indexed owner, bytes32 indexed authorizationId);

    // ------------------------------------------------------------- errors

    // InvalidTerms codes: 1 owner, 2 hub token, 3 allowedCaller, 4 period, 5 amounts, 6 asset count, 7 asset address,
    // 8 weights, 9 price feed missing, 10 duplicate asset, 11 route, 12 drift/cost/age limits, 13 BAG hashes,
    // 14 symbol, 15 decimals.
    error AuthorizationMismatch(bytes32 expected, bytes32 given);
    error InvalidOwnerSignature();
    error CallerNotAllowed(address caller);
    error RevokedAuthorization(bytes32 authorizationId);
    error NotDue();
    error Expired();
    error RunDeadlinePassed(uint256 deadline);
    error Exhausted();
    error BadTrade(uint256 code);
    error NoPosition();
    error DriftTooSmall(uint256 driftBps, uint256 minDriftBps);
    error AmountLimit(uint256 soldUsd, uint256 limitUsd);
    /// @notice Trading `asset` moved it past its target, or traded it in the wrong direction.
    error WrongDirection(address asset);
    error NotWorthIt(uint256 costUsd, uint256 correctedUsd);
    error AssetDecimalsMismatch(address asset);
    error TransferMismatch(address token, uint256 expected, uint256 received);
    error AdapterAllowanceLeft(address token, uint256 left);
    error OutputBelowMinimum(address token, uint256 received, uint256 minimum);
    error HubLeftover(uint256 left);

    constructor(address bagFactory_, address strategyRegistry_, address adapter_, string memory chainLabel_)
        EIP712('BagRebalanceExecutor', '1')
        BagBinding(bagFactory_, strategyRegistry_, chainLabel_)
    {
        if (adapter_ == address(0)) revert ZeroAddress();
        address router = IDcaSwapAdapter(adapter_).swapRouter();
        if (router == address(0)) revert ZeroAddress();
        adapter = IDcaSwapAdapter(adapter_);
        swapRouter = router;
    }

    // ------------------------------------------------------------- execute

    /// @notice One rebalance. Callable by the signed `allowedCaller` or the owner; reverts as a whole when any limit
    /// is not met.
    function execute(RebalanceAuthorization calldata a, RunParams calldata r, bytes calldata ownerSignature)
        external
        nonReentrant
        returns (uint256 executionIndex)
    {
        bytes32 id = _authorize(a, r, ownerSignature);
        executionIndex = _reserve(_state[a.owner][id], a.limits, r.deadline);
        _run(a, r, id, executionIndex);
    }

    /// @dev Who may run it, whether it still stands, and whether its terms describe the registered BAG.
    function _authorize(RebalanceAuthorization calldata a, RunParams calldata r, bytes calldata ownerSignature) private view returns (bytes32 id) {
        id = _authorizationId(a);
        if (r.authorizationId != id) revert AuthorizationMismatch(id, r.authorizationId);
        if (_state[a.owner][id].revoked) revert RevokedAuthorization(id);
        if (msg.sender != a.allowedCaller && msg.sender != a.owner) revert CallerNotAllowed(msg.sender);
        if (!SignatureChecker.isValidSignatureNow(a.owner, id, ownerSignature)) revert InvalidOwnerSignature();
        _checkTerms(a);
        _checkBag(a.bag, _compositionHash(a.assets));
    }

    /// @dev Value the position, check the proposal, trade, value it again and judge the difference.
    function _run(RebalanceAuthorization calldata a, RunParams calldata r, bytes32 id, uint256 executionIndex) private {
        uint256[] memory price = _prices(a);
        Position memory before = _position(a, price);
        if (before.maxDriftBps < a.limits.minDriftBps) revert DriftTooSmall(before.maxDriftBps, a.limits.minDriftBps);
        _checkTrades(a, r, before);
        uint256 soldUsd = _spendLimits(_state[a.owner][id], a, r, price);
        _trade(a, r, id);
        Position memory afterwards = _position(a, price);
        _checkDirections(a, before, afterwards);
        (uint256 cost, uint256 corrected) = _worth(a.limits.maxCostBps, before, afterwards);
        emit Rebalanced(a.owner, id, executionIndex, soldUsd, corrected, cost, before.maxDriftBps, afterwards.maxDriftBps);
    }

    function _spendLimits(RunState storage st, RebalanceAuthorization calldata a, RunParams calldata r, uint256[] memory price) private returns (uint256 soldUsd) {
        soldUsd = _soldUsd(a, r.sells, price);
        if (soldUsd > a.limits.maxPerRunUsd) revert AmountLimit(soldUsd, a.limits.maxPerRunUsd);
        st.soldUsd += soldUsd;
        if (st.soldUsd > a.limits.maxTotalUsd) revert AmountLimit(st.soldUsd, a.limits.maxTotalUsd);
    }

    function _checkDirections(RebalanceAuthorization calldata a, Position memory before, Position memory afterwards) private pure {
        int256 tolerance = int256(_tolerance(before.nav, afterwards.nav));
        for (uint256 i = 0; i < before.value.length; i++) {
            // The run's own cost lowers every target a little, so an asset it did not trade may end up slightly over.
            if (before.value[i] == afterwards.value[i]) continue;
            bool sold = afterwards.value[i] < before.value[i];
            if (sold ? afterwards.gap[i] < -tolerance : afterwards.gap[i] > tolerance) revert WrongDirection(a.assets[i].asset);
        }
    }

    function _worth(uint256 maxCostBps, Position memory before, Position memory afterwards) private pure returns (uint256 cost, uint256 corrected) {
        cost = before.nav > afterwards.nav ? before.nav - afterwards.nav : 0;
        corrected = before.misplaced > afterwards.misplaced ? before.misplaced - afterwards.misplaced : 0;
        if (corrected == 0 || cost * TOTAL_BPS > corrected * maxCostBps) revert NotWorthIt(cost, corrected);
    }

    /// @dev A purchase sized to reach its target exactly lands above it by at most the value the run cost.
    function _tolerance(uint256 navBefore, uint256 navAfter) private pure returns (uint256) {
        return navBefore > navAfter ? navBefore - navAfter : navAfter - navBefore;
    }

    // ------------------------------------------------------------- revocation

    /// @notice Stops an authorization for good. The token allowances stay; revoke them in the tokens separately.
    function revoke(bytes32 authorizationId) external {
        _revoke(msg.sender, authorizationId);
    }

    /// @notice Gasless revocation: anyone may submit the owner's signed `Revocation`.
    function revokeBySig(address owner, bytes32 authorizationId, bytes calldata signature) external {
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(REVOCATION_TYPEHASH, owner, authorizationId)));
        if (!SignatureChecker.isValidSignatureNow(owner, digest, signature)) revert InvalidOwnerSignature();
        _revoke(owner, authorizationId);
    }

    function _revoke(address owner, bytes32 authorizationId) private {
        RunState storage st = _state[owner][authorizationId];
        if (st.revoked) return;
        st.revoked = true;
        emit AuthorizationRevoked(owner, authorizationId);
    }

    // ------------------------------------------------------------- views

    function getState(address owner, bytes32 authorizationId) external view returns (RunState memory) {
        return _state[owner][authorizationId];
    }

    function authorizationIdOf(RebalanceAuthorization calldata a) external view returns (bytes32) {
        return _authorizationId(a);
    }

    /// @notice The position as a run mined now would see it: total value and each asset's distance from its target,
    /// USD with 18 decimals. Reverts like `execute` when a feed cannot be used.
    function positionOf(RebalanceAuthorization calldata a) external view returns (uint256 nav, int256[] memory gapUsd, uint256 maxDriftBps) {
        Position memory p = _position(a, _prices(a));
        return (p.nav, p.gap, p.maxDriftBps);
    }

    // ------------------------------------------------------------- hashing

    function _authorizationId(RebalanceAuthorization calldata a) private view returns (bytes32) {
        bytes32[] memory assetHashes = new bytes32[](a.assets.length);
        for (uint256 i = 0; i < a.assets.length; i++) {
            ManagedAsset calldata m = a.assets[i];
            assetHashes[i] = keccak256(abi.encode(MANAGED_ASSET_TYPEHASH, m.asset, keccak256(bytes(m.symbol)), m.weightBps, m.decimals, m.priceFeed, m.reserveRaw));
        }
        bytes32[4] memory parts = [
            keccak256(abi.encode(BAG_REF_TYPEHASH, a.bag)),
            keccak256(abi.encodePacked(assetHashes)),
            keccak256(abi.encode(LIMITS_TYPEHASH, a.limits)),
            keccak256(abi.encode(ROUTE_TYPEHASH, a.route))
        ];
        return _hashTypedDataV4(keccak256(abi.encode(AUTHORIZATION_TYPEHASH, a.owner, a.hubToken, a.allowedCaller, parts, a.nonce)));
    }

    function _compositionHash(ManagedAsset[] calldata assets) private view returns (bytes32) {
        bytes memory rows;
        for (uint256 i = 0; i < assets.length; i++) {
            rows = _appendRow(rows, assets[i].asset, assets[i].symbol, assets[i].decimals, assets[i].weightBps);
        }
        return keccak256(rows);
    }

    // ------------------------------------------------------------- checks

    function _checkTerms(RebalanceAuthorization calldata a) private view {
        if (a.owner == address(0) || a.owner == address(this) || a.owner == address(adapter) || a.owner == swapRouter) revert InvalidTerms(1);
        if (a.hubToken == address(0) || a.hubToken == address(adapter) || a.hubToken == swapRouter) revert InvalidTerms(2);
        if (a.allowedCaller == address(0)) revert InvalidTerms(3);
        Limits calldata l = a.limits;
        if (l.startsAt == 0 || l.expiresAt <= l.startsAt || l.maxRuns == 0 || l.cooldownSeconds == 0) revert InvalidTerms(4);
        if (l.maxPerRunUsd == 0 || l.maxTotalUsd < l.maxPerRunUsd) revert InvalidTerms(5);
        if (l.minDriftBps == 0 || l.minDriftBps >= TOTAL_BPS || l.maxCostBps == 0 || l.maxCostBps > MAX_COST_BPS || l.maxAgeSeconds == 0) {
            revert InvalidTerms(12);
        }
        if (a.route.adapter != address(adapter) || a.route.swapRouter != swapRouter) revert InvalidTerms(11);
        _checkAssets(a);
    }

    function _checkAssets(RebalanceAuthorization calldata a) private view {
        uint256 n = a.assets.length;
        if (n < 2 || n > MAX_ASSETS) revert InvalidTerms(6);
        uint256 weights;
        for (uint256 i = 0; i < n; i++) {
            ManagedAsset calldata m = a.assets[i];
            if (m.asset == address(0) || m.asset == a.hubToken || m.asset == address(adapter) || m.asset == swapRouter) revert InvalidTerms(7);
            if (m.weightBps == 0) revert InvalidTerms(8);
            if (m.priceFeed == address(0)) revert InvalidTerms(9);
            if (m.decimals > MAX_DECIMALS) revert InvalidTerms(15);
            for (uint256 j = 0; j < i; j++) if (a.assets[j].asset == m.asset) revert InvalidTerms(10);
            _checkSymbol(m.symbol);
            weights += m.weightBps;
        }
        if (weights != TOTAL_BPS) revert InvalidTerms(8);
    }

    /// @dev Period, cooldown and run count. Rolls back with the transaction on any later failure.
    function _reserve(RunState storage st, Limits calldata l, uint64 deadline) private returns (uint256 index) {
        uint256 t = block.timestamp;
        if (t < l.startsAt) revert NotDue();
        if (t >= l.expiresAt) revert Expired();
        if (t > deadline) revert RunDeadlinePassed(deadline);
        if (st.runs != 0 && t < uint256(st.lastRunAt) + l.cooldownSeconds) revert NotDue();
        if (st.runs >= l.maxRuns) revert Exhausted();
        index = st.runs;
        st.runs += 1;
        st.lastRunAt = uint64(t);
    }

    /// @dev Codes: 1 nothing to sell or buy, 2 unknown asset, 3 asset traded twice, 4 amount, 5 shares are not whole.
    function _checkTrades(RebalanceAuthorization calldata a, RunParams calldata r, Position memory p) private pure {
        if (r.sells.length == 0 || r.buys.length == 0) revert BadTrade(1);
        bool[] memory seen = new bool[](a.assets.length);
        for (uint256 i = 0; i < r.sells.length; i++) {
            uint256 k = _markTrade(r.sells[i], seen);
            if (p.gap[k] <= 0) revert WrongDirection(a.assets[k].asset);
        }
        uint256 shares;
        for (uint256 i = 0; i < r.buys.length; i++) {
            uint256 k = _markTrade(r.buys[i], seen);
            if (p.gap[k] >= 0) revert WrongDirection(a.assets[k].asset);
            shares += r.buys[i].amount;
        }
        if (shares != TOTAL_BPS) revert BadTrade(5);
    }

    function _markTrade(Trade calldata t, bool[] memory seen) private pure returns (uint256 k) {
        k = t.assetIndex;
        if (k >= seen.length) revert BadTrade(2);
        if (seen[k]) revert BadTrade(3);
        if (t.amount == 0) revert BadTrade(4);
        seen[k] = true;
    }

    // ------------------------------------------------------------- valuation

    /// @dev USD (18 decimals) of one whole token, ×1e18 for precision on tokens with a tiny price.
    function _prices(RebalanceAuthorization calldata a) private view returns (uint256[] memory price) {
        price = new uint256[](a.assets.length);
        for (uint256 i = 0; i < price.length; i++) {
            ManagedAsset calldata m = a.assets[i];
            if (IERC20Metadata(m.asset).decimals() != m.decimals) revert AssetDecimalsMismatch(m.asset);
            (uint256 answer, uint256 feedDecimals) = PriceFeed.read(m.priceFeed, a.limits.maxAgeSeconds);
            price[i] = Math.mulDiv(answer, 1e36, 10 ** feedDecimals);
        }
    }

    function _usd(uint256 amountRaw, uint256 price, uint8 decimals) private pure returns (uint256) {
        return Math.mulDiv(amountRaw, price, 10 ** (uint256(decimals) + 18));
    }

    function _soldUsd(RebalanceAuthorization calldata a, Trade[] calldata sells, uint256[] memory price) private pure returns (uint256 sum) {
        for (uint256 i = 0; i < sells.length; i++) sum += _usd(sells[i].amount, price[sells[i].assetIndex], a.assets[sells[i].assetIndex].decimals);
    }

    function _position(RebalanceAuthorization calldata a, uint256[] memory price) private view returns (Position memory p) {
        uint256 n = price.length;
        p.value = new uint256[](n);
        p.gap = new int256[](n);
        for (uint256 i = 0; i < n; i++) {
            ManagedAsset calldata m = a.assets[i];
            uint256 balance = IERC20(m.asset).balanceOf(a.owner);
            p.value[i] = balance > m.reserveRaw ? _usd(balance - m.reserveRaw, price[i], m.decimals) : 0;
            p.nav += p.value[i];
        }
        if (p.nav == 0) revert NoPosition();
        for (uint256 i = 0; i < n; i++) {
            uint256 target = Math.mulDiv(p.nav, a.assets[i].weightBps, TOTAL_BPS);
            p.gap[i] = int256(p.value[i]) - int256(target);
            uint256 distance = p.value[i] > target ? p.value[i] - target : target - p.value[i];
            if (p.value[i] > target) p.misplaced += distance;
            uint256 drift = Math.mulDiv(distance, TOTAL_BPS, p.nav);
            if (drift > p.maxDriftBps) p.maxDriftBps = drift;
        }
    }

    // ------------------------------------------------------------- trading

    function _trade(RebalanceAuthorization calldata a, RunParams calldata r, bytes32 id) private {
        IERC20 hub = IERC20(a.hubToken);
        uint256 hubBase = hub.balanceOf(address(this));
        for (uint256 i = 0; i < r.sells.length; i++) _sell(a, r.sells[i], id);
        uint256 proceeds = hub.balanceOf(address(this)) - hubBase;
        uint256 left = proceeds;
        for (uint256 i = 0; i < r.buys.length; i++) {
            uint256 spend = i == r.buys.length - 1 ? left : (proceeds * r.buys[i].amount) / TOTAL_BPS;
            left -= spend;
            _buy(a, r.buys[i], spend, id);
        }
        uint256 end = hub.balanceOf(address(this));
        if (end != hubBase) revert HubLeftover(end > hubBase ? end - hubBase : 0);
    }

    /// @dev Pulls exactly the sold amount from the owner, never touching the reserve, and swaps it into the hub here.
    function _sell(RebalanceAuthorization calldata a, Trade calldata t, bytes32 id) private {
        address asset = a.assets[t.assetIndex].asset;
        _pull(asset, a.owner, t.amount, a.assets[t.assetIndex].reserveRaw);
        uint256 hubReceived = _swap(asset, a.hubToken, t.amount, t.minOut, address(this), t.route);
        emit AssetSold(a.owner, id, asset, t.amount, hubReceived);
    }

    function _pull(address asset, address owner, uint256 amount, uint256 reserveRaw) private {
        IERC20 token = IERC20(asset);
        uint256 ownerBalance = token.balanceOf(owner);
        if (ownerBalance < reserveRaw || ownerBalance - reserveRaw < amount) revert BadTrade(4);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(owner, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before;
        if (received != amount) revert TransferMismatch(asset, amount, received);
    }

    function _buy(RebalanceAuthorization calldata a, Trade calldata t, uint256 spend, bytes32 id) private {
        address asset = a.assets[t.assetIndex].asset;
        uint256 received = _swap(a.hubToken, asset, spend, t.minOut, a.owner, t.route);
        emit AssetBought(a.owner, id, asset, spend, received);
    }

    /// @dev Exact approval, must be fully used; the output is measured here, not taken from the adapter.
    function _swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address to, bytes calldata route) private returns (uint256 received) {
        uint256 before = IERC20(tokenOut).balanceOf(to);
        IERC20(tokenIn).forceApprove(address(adapter), amountIn);
        adapter.swapExactIn(tokenIn, tokenOut, amountIn, minOut, to, route);
        uint256 left = IERC20(tokenIn).allowance(address(this), address(adapter));
        if (left != 0) revert AdapterAllowanceLeft(tokenIn, left);
        received = IERC20(tokenOut).balanceOf(to) - before;
        if (received < minOut) revert OutputBelowMinimum(tokenOut, received, minOut);
    }
}
