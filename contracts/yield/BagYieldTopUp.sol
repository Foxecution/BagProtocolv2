// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {IERC4626} from '@openzeppelin/contracts/interfaces/IERC4626.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {EIP712} from '@openzeppelin/contracts/utils/cryptography/EIP712.sol';
import {SignatureChecker} from '@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol';
import {Math} from '@openzeppelin/contracts/utils/math/Math.sol';

/// @title BagYieldTopUp
/// @notice Optional helper for money that waits in the owner's wallet for a recurring buy. The
/// owner keeps the waiting USDC/USDG as shares of an ERC-4626 lending vault, IN THEIR OWN WALLET.
/// Shortly before a buy, the signed keeper calls `topUp`, which turns just enough of those shares
/// back into the plain token, paid to the owner. The buy itself (BagDcaExecutor) is unaware of this
/// contract: it pulls the token from the owner's wallet as always.
///
/// TRUST BOUNDARY. This contract never holds tokens or shares, and has no owner, admin, pause,
/// upgrade, fee or arbitrary call. The vault's payment can only go to the share owner, because
/// receiver and owner are the same address in the single `withdraw` call it makes. The keeper
/// chooses only WHEN to call and how much, up to the signed limits. The worst a bad keeper can do
/// is move money from the vault to its owner's wallet early, which costs the owner interest.
///
/// NOT covered: the vault itself. If the vault loses money, is illiquid or is malicious, this
/// contract cannot repair that. `minAssetsPerShare` only stops AUTOMATIC withdrawals at a loss
/// beyond what the owner signed; the owner can always withdraw from the vault directly.
contract BagYieldTopUp is EIP712, ReentrancyGuard {
    /// @param owner              holds the vault shares and receives every payment
    /// @param vault              the ERC-4626 vault
    /// @param asset              the vault's token (checked against `vault.asset()`)
    /// @param allowedCaller      the keeper that may call `topUp`; the owner always may. Zero = owner only
    /// @param maxBalanceAfter    a top-up never lifts the owner's token balance above this
    /// @param maxTotalAssets     lifetime cap on the assets withdrawn under this authorization
    /// @param minAssetsPerShare  lowest accepted price: asset raw units per 10^shareDecimals shares
    /// @param validAfter         first second the authorization works
    /// @param expiresAt          first second it no longer works
    /// @param nonce              any number; makes otherwise equal authorizations distinct
    struct YieldAuthorization {
        address owner;
        address vault;
        address asset;
        address allowedCaller;
        uint256 maxBalanceAfter;
        uint256 maxTotalAssets;
        uint256 minAssetsPerShare;
        uint64 validAfter;
        uint64 expiresAt;
        uint256 nonce;
    }

    struct TopUpState {
        uint256 withdrawn;
        bool revoked;
    }

    bytes32 public constant YIELD_AUTHORIZATION_TYPEHASH =
        keccak256(
            'YieldAuthorization(address owner,address vault,address asset,address allowedCaller,uint256 maxBalanceAfter,uint256 maxTotalAssets,uint256 minAssetsPerShare,uint64 validAfter,uint64 expiresAt,uint256 nonce)'
        );
    bytes32 public constant YIELD_REVOCATION_TYPEHASH = keccak256('YieldRevocation(address owner,bytes32 authorizationId)');
    uint256 private constant MAX_SHARE_DECIMALS = 36;

    mapping(address owner => mapping(bytes32 authorizationId => TopUpState)) private _state;

    event ToppedUp(address indexed owner, bytes32 indexed authorizationId, address indexed vault, uint256 assets, uint256 shares);
    event YieldAuthorizationRevoked(address indexed owner, bytes32 indexed authorizationId);

    error InvalidTerms();
    error CallerNotAllowed(address caller);
    error InvalidOwnerSignature();
    error AuthorizationRevoked(bytes32 authorizationId);
    error NotActive();
    error AssetMismatch(address signed, address actual);
    error TargetAboveLimit(uint256 target, uint256 limit);
    /// @dev The owner already holds `target` or more.
    error NothingMissing(uint256 balance, uint256 target);
    error TotalExceeded(uint256 requested, uint256 left);
    error PaymentMismatch(uint256 expected, uint256 received);
    error SharePriceTooLow(uint256 sharesBurned, uint256 maxShares);

    constructor() EIP712('BagYieldTopUp', '1') {}

    /// @notice Withdraws exactly what the owner's balance lacks to reach `targetBalance`.
    /// Needs the owner's allowance on the VAULT SHARES. Reverts as a whole on any failed check.
    /// @return assets the amount paid to the owner
    function topUp(YieldAuthorization calldata a, uint256 targetBalance, bytes calldata ownerSignature) external nonReentrant returns (uint256 assets) {
        bytes32 id = _authorizationId(a);
        TopUpState storage st = _state[a.owner][id];
        if (st.revoked) revert AuthorizationRevoked(id);
        if (msg.sender != a.allowedCaller && msg.sender != a.owner) revert CallerNotAllowed(msg.sender);
        if (a.owner == address(0) || a.minAssetsPerShare == 0 || a.vault == a.asset) revert InvalidTerms();
        if (!SignatureChecker.isValidSignatureNow(a.owner, id, ownerSignature)) revert InvalidOwnerSignature();
        if (block.timestamp < a.validAfter || block.timestamp >= a.expiresAt) revert NotActive();
        address actual = IERC4626(a.vault).asset();
        if (actual != a.asset) revert AssetMismatch(a.asset, actual);
        if (targetBalance > a.maxBalanceAfter) revert TargetAboveLimit(targetBalance, a.maxBalanceAfter);

        uint256 balanceBefore = IERC20(a.asset).balanceOf(a.owner);
        if (balanceBefore >= targetBalance) revert NothingMissing(balanceBefore, targetBalance);
        assets = targetBalance - balanceBefore;
        uint256 left = a.maxTotalAssets - st.withdrawn;
        if (assets > left) revert TotalExceeded(assets, left);
        st.withdrawn += assets;

        uint256 shares = _withdraw(a, assets, balanceBefore);
        emit ToppedUp(a.owner, id, a.vault, assets, shares);
    }

    /// @dev Both sides are measured here, by balance; the vault's own return value is not trusted.
    function _withdraw(YieldAuthorization calldata a, uint256 assets, uint256 balanceBefore) private returns (uint256 shares) {
        uint256 shareDecimals = IERC4626(a.vault).decimals();
        if (shareDecimals > MAX_SHARE_DECIMALS) revert InvalidTerms();
        uint256 sharesBefore = IERC20(a.vault).balanceOf(a.owner);

        IERC4626(a.vault).withdraw(assets, a.owner, a.owner);

        uint256 balanceAfter = IERC20(a.asset).balanceOf(a.owner);
        uint256 received = balanceAfter > balanceBefore ? balanceAfter - balanceBefore : 0;
        if (received != assets) revert PaymentMismatch(assets, received);
        uint256 sharesAfter = IERC20(a.vault).balanceOf(a.owner);
        shares = sharesBefore > sharesAfter ? sharesBefore - sharesAfter : 0;
        uint256 maxShares = Math.mulDiv(assets, 10 ** shareDecimals, a.minAssetsPerShare, Math.Rounding.Ceil);
        if (shares > maxShares) revert SharePriceTooLow(shares, maxShares);
    }

    /// @notice Stops an authorization for good, also before its first use.
    function revoke(bytes32 authorizationId) external {
        _revoke(msg.sender, authorizationId);
    }

    /// @notice Gasless revocation: anyone may submit the owner's signed `YieldRevocation`.
    function revokeBySig(address owner, bytes32 authorizationId, bytes calldata signature) external {
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(YIELD_REVOCATION_TYPEHASH, owner, authorizationId)));
        if (!SignatureChecker.isValidSignatureNow(owner, digest, signature)) revert InvalidOwnerSignature();
        _revoke(owner, authorizationId);
    }

    function _revoke(address owner, bytes32 authorizationId) private {
        TopUpState storage st = _state[owner][authorizationId];
        if (st.revoked) return;
        st.revoked = true;
        emit YieldAuthorizationRevoked(owner, authorizationId);
    }

    function getState(address owner, bytes32 authorizationId) external view returns (TopUpState memory) {
        return _state[owner][authorizationId];
    }

    function authorizationIdOf(YieldAuthorization calldata a) external view returns (bytes32) {
        return _authorizationId(a);
    }

    function _authorizationId(YieldAuthorization calldata a) private view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(YIELD_AUTHORIZATION_TYPEHASH, a)));
    }
}
