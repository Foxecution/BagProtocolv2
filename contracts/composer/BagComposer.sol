// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {BagSwapVenues, Factory, Hop, IPoolManager, IWrappedNative} from "./BagSwapVenues.sol";

/// @dev contracts/RedeemSettlement.sol, ABI only.
interface IRedeemSettlement {
    struct Settlement {
        bytes32 redemptionId;
        address user;
        address creator;
        address rootCreator;
        address executor;
        bytes32 contextHash;
        uint256 consumedBasis;
        uint256 lossCarry;
        uint256 feeRateBps;
        uint256 minUserProceeds;
        uint256 deadline;
    }

    function settleCompact(Settlement calldata s, uint256 amount, bytes32 r, bytes32 vs) external returns (uint256);
}

/// @title BagComposer
/// @notice BAG's own composer: many swaps, one transaction, one signature, all or nothing. It buys a basket, sells
/// one, rebalances one through a stablecoin, or sells one into a RedeemSettlement, on Uniswap v3/v4 and Slipstream
/// pools directly. Replaces LI.FI Composer (docs/BAG_COMPOSER.md).
///
/// Why it is safe to approve:
///  - Funds are only ever pulled from `msg.sender`. No function takes a payer.
///  - No arbitrary call: the only external calls are to the tokens in a route, pools resolved from the fixed
///    factories, the v4 PoolManager, WETH, and `settleCompact` on the settlement contract the caller named.
///  - It holds nothing between transactions, and there is no owner, no fee, no pause and no upgrade.
///  - Every swap has a non-zero minimum, checked against what the recipient's balance actually gained.
/// NOT AUDITED.
contract BagComposer is BagSwapVenues, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Native ETH, as a leg's input or output token.
    address public constant NATIVE = address(0);
    uint256 private constant BPS = 10_000;

    /// @notice Sells exactly `amountIn` of `tokenIn` for at least `minOut` of `tokenOut`.
    struct Leg {
        address tokenIn;
        uint256 amountIn;
        address tokenOut;
        uint256 minOut;
        Hop[] hops;
    }

    /// @notice A share of what the first stage of `rebalance` produced, spent on `tokenOut`.
    struct Share {
        uint256 bps;
        address tokenOut;
        uint256 minOut;
        Hop[] hops;
    }

    /// @notice What RedeemSettlement's attestor signed, without the user and the executor (always `msg.sender` and
    /// this contract). `feeRateAndDeadline` is `deadline << 16 | feeRateBps`. The amount settled is not here: it is
    /// what the settlement contract's balance gained in this call.
    struct SettleArgs {
        bytes32 redemptionId;
        address creator;
        address rootCreator;
        bytes32 contextHash;
        uint256 consumedBasis;
        uint256 lossCarry;
        uint256 minUserProceeds;
        uint256 feeRateAndDeadline;
        bytes32 r;
        bytes32 vs;
    }

    error Expired();
    error NoLegs();
    error ZeroAmount();
    error NoMinimum();
    error BadRoute();
    error WrongNativeValue(uint256 sent, uint256 required);
    error InsufficientOutput(address token, uint256 received, uint256 minimum);
    error SharesNotWhole(uint256 totalBps);
    error NativeTransferFailed();
    error UnexpectedNative();

    event Swapped(address indexed user, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut);

    constructor(IWrappedNative _weth, IPoolManager _poolManager, Factory[] memory factories_)
        BagSwapVenues(_weth, _poolManager, factories_)
    {}

    /// @dev ETH only arrives from unwrapping WETH or from the v4 PoolManager.
    receive() external payable {
        if (msg.sender != address(weth) && msg.sender != address(poolManager)) revert UnexpectedNative();
    }

    modifier before(uint256 deadline) {
        if (block.timestamp > deadline) revert Expired();
        _;
    }

    /// @notice Runs every leg, each paying the caller. Buying a basket (one input, many outputs) and selling one
    /// (many inputs, one output) are both this.
    function swap(Leg[] calldata legs, uint256 deadline)
        external
        payable
        nonReentrant
        before(deadline)
        returns (uint256[] memory amountsOut)
    {
        if (legs.length == 0) revert NoLegs();
        _wrapNativeInput(legs);
        amountsOut = new uint256[](legs.length);
        for (uint256 i = 0; i < legs.length; i++) {
            amountsOut[i] = _runLeg(legs[i], msg.sender);
        }
    }

    /// @notice Sells every leg into `hub`, then spends the proceeds across `shares`. The last share takes the
    /// rounding remainder, so nothing of the hub token is left here.
    function rebalance(Leg[] calldata sells, address hub, Share[] calldata shares, uint256 deadline)
        external
        nonReentrant
        before(deadline)
        returns (uint256[] memory amountsOut)
    {
        if (sells.length == 0 || shares.length == 0) revert NoLegs();
        uint256 proceeds;
        for (uint256 i = 0; i < sells.length; i++) {
            if (sells[i].tokenIn == NATIVE || sells[i].tokenOut != hub || hub == NATIVE) revert BadRoute();
            proceeds += _runLeg(sells[i], address(this));
        }
        amountsOut = new uint256[](shares.length);
        uint256 totalBps;
        uint256 left = proceeds;
        for (uint256 j = 0; j < shares.length; j++) {
            Share calldata s = shares[j];
            if (s.bps == 0) revert ZeroAmount();
            totalBps += s.bps;
            uint256 amount = j == shares.length - 1 ? left : (proceeds * s.bps) / BPS;
            left -= amount;
            amountsOut[j] = _swapRoute(hub, amount, s.tokenOut, s.minOut, s.hops, msg.sender);
        }
        if (totalBps != BPS) revert SharesNotWhole(totalBps);
    }

    /// @notice Sells every leg into one token, delivered straight to a RedeemSettlement, then settles for the
    /// caller. A leg already in that token has no hops and is handed over as is.
    function sellAndSettle(Leg[] calldata legs, address settlement, SettleArgs calldata a, uint256 deadline)
        external
        nonReentrant
        before(deadline)
        returns (uint256 userProceeds)
    {
        if (legs.length == 0) revert NoLegs();
        address output = legs[0].tokenOut;
        uint256 proceeds;
        for (uint256 i = 0; i < legs.length; i++) {
            Leg calldata leg = legs[i];
            if (leg.tokenIn == NATIVE || leg.tokenOut != output || output == NATIVE) revert BadRoute();
            if (leg.tokenIn == output) {
                if (leg.hops.length != 0) revert BadRoute();
                if (leg.amountIn == 0) revert ZeroAmount();
                uint256 balance = IERC20(output).balanceOf(settlement);
                IERC20(output).safeTransferFrom(msg.sender, settlement, leg.amountIn);
                proceeds += IERC20(output).balanceOf(settlement) - balance;
            } else {
                proceeds += _runLeg(leg, settlement);
            }
        }
        return _settle(settlement, a, proceeds);
    }

    function _settle(address settlement, SettleArgs calldata a, uint256 amount) private returns (uint256) {
        IRedeemSettlement.Settlement memory s = IRedeemSettlement.Settlement({
            redemptionId: a.redemptionId,
            user: msg.sender,
            creator: a.creator,
            rootCreator: a.rootCreator,
            executor: address(this),
            contextHash: a.contextHash,
            consumedBasis: a.consumedBasis,
            lossCarry: a.lossCarry,
            feeRateBps: a.feeRateAndDeadline & 0xFFFF,
            minUserProceeds: a.minUserProceeds,
            deadline: a.feeRateAndDeadline >> 16
        });
        return IRedeemSettlement(settlement).settleCompact(s, amount, a.r, a.vs);
    }

    /// @dev The caller's ETH must be exactly what the native legs spend.
    function _wrapNativeInput(Leg[] calldata legs) private {
        uint256 required;
        for (uint256 i = 0; i < legs.length; i++) {
            if (legs[i].tokenIn == NATIVE) required += legs[i].amountIn;
        }
        if (msg.value != required) revert WrongNativeValue(msg.value, required);
        if (required > 0) weth.deposit{value: required}();
    }

    function _runLeg(Leg calldata leg, address to) private returns (uint256 amountOut) {
        address tokenIn = leg.tokenIn;
        uint256 amountIn = leg.amountIn;
        if (tokenIn == NATIVE) {
            tokenIn = address(weth);
        } else {
            // What arrived, not what was asked for: some tokens round a transfer down.
            uint256 balance = IERC20(tokenIn).balanceOf(address(this));
            IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
            amountIn = IERC20(tokenIn).balanceOf(address(this)) - balance;
        }
        amountOut = _swapRoute(tokenIn, amountIn, leg.tokenOut, leg.minOut, leg.hops, to);
    }

    function _swapRoute(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, Hop[] calldata hops, address to)
        private
        returns (uint256 received)
    {
        if (amountIn == 0) revert ZeroAmount();
        if (minOut == 0) revert NoMinimum();
        bool nativeOut = tokenOut == NATIVE;
        address routeOut = nativeOut ? address(weth) : tokenOut;
        if (hops.length == 0 || hops[hops.length - 1].tokenOut != routeOut) revert BadRoute();

        address holder = nativeOut ? address(this) : to;
        uint256 balance = IERC20(routeOut).balanceOf(holder);
        _walk(tokenIn, amountIn, hops, holder);
        received = IERC20(routeOut).balanceOf(holder) - balance;
        if (received < minOut) revert InsufficientOutput(tokenOut, received, minOut);
        if (nativeOut) {
            weth.withdraw(received);
            _sendNative(to, received);
        }
        emit Swapped(msg.sender, tokenIn, tokenOut, amountIn, received);
    }

    /// @dev Hop by hop through this contract; the last pool pays `holder` directly.
    function _walk(address token, uint256 amount, Hop[] calldata hops, address holder) private {
        for (uint256 i = 0; i < hops.length; i++) {
            Hop memory hop = hops[i];
            amount = _swapHop(token, amount, hop, i == hops.length - 1 ? holder : address(this));
            token = hop.tokenOut;
        }
    }

    function _sendNative(address to, uint256 amount) private {
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
    }

    function _onPoolCallback(address tokenIn, uint256 owed, uint256) internal override {
        IERC20(tokenIn).safeTransfer(msg.sender, owed);
    }

    function _settleV4(address currencyIn, address currencyOut, uint256 amountIn, uint256 amountOut, address to) internal override {
        poolManager.sync(currencyIn);
        if (currencyIn == address(0)) {
            weth.withdraw(amountIn);
            poolManager.settle{value: amountIn}();
        } else {
            IERC20(currencyIn).safeTransfer(address(poolManager), amountIn);
            poolManager.settle();
        }
        if (currencyOut == address(0)) {
            poolManager.take(address(0), address(this), amountOut);
            weth.deposit{value: amountOut}();
            if (to != address(this)) IERC20(address(weth)).safeTransfer(to, amountOut);
        } else {
            poolManager.take(currencyOut, to, amountOut);
        }
    }
}
