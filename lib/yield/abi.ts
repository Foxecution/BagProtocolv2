import { parseAbi } from 'viem';

export const ERC4626_ABI = parseAbi([
  'function asset() view returns (address)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function totalAssets() view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function previewWithdraw(uint256 assets) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
]);

const AUTH =
  'struct YieldAuthorization { address owner; address vault; address asset; address allowedCaller; uint256 maxBalanceAfter; uint256 maxTotalAssets; uint256 minAssetsPerShare; uint64 validAfter; uint64 expiresAt; uint256 nonce; }';

export const YIELD_TOP_UP_ABI = parseAbi([
  AUTH,
  'struct TopUpState { uint256 withdrawn; bool revoked; }',
  'function topUp(YieldAuthorization a, uint256 targetBalance, bytes ownerSignature) returns (uint256 assets)',
  'function revoke(bytes32 authorizationId)',
  'function revokeBySig(address owner, bytes32 authorizationId, bytes signature)',
  'function getState(address owner, bytes32 authorizationId) view returns (TopUpState)',
  'function authorizationIdOf(YieldAuthorization a) view returns (bytes32)',
  'event ToppedUp(address indexed owner, bytes32 indexed authorizationId, address indexed vault, uint256 assets, uint256 shares)',
  'event YieldAuthorizationRevoked(address indexed owner, bytes32 indexed authorizationId)',
  'error InvalidTerms()',
  'error CallerNotAllowed(address caller)',
  'error InvalidOwnerSignature()',
  'error AuthorizationRevoked(bytes32 authorizationId)',
  'error NotActive()',
  'error AssetMismatch(address signed, address actual)',
  'error TargetAboveLimit(uint256 target, uint256 limit)',
  'error NothingMissing(uint256 balance, uint256 target)',
  'error TotalExceeded(uint256 requested, uint256 left)',
  'error PaymentMismatch(uint256 expected, uint256 received)',
  'error SharePriceTooLow(uint256 sharesBurned, uint256 maxShares)',
]);
