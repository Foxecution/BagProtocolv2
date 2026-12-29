import { hashTypedData, parseAbi } from 'viem';
import { isNativeToken, normalizeAddress } from './chains';
import { DCA_AUTHORIZATION_TYPES, dcaCompositionHash, dcaRegisteredAssets } from './dca';
import { computeDefinitionHash } from './definition';
import { BagSdkError } from './errors';
import type { BagDocument, Hex } from './types';
import { validateBag } from './validate';

// -----------------------------------------------------------------------------
// Automatic rebalancing v1 (contracts/rebalance/BagRebalanceExecutor.sol).
// Pure helpers: the SDK never signs, sends or stores anything.
//
// The owner signs ONE EIP-712 `RebalanceAuthorization`: which BAG, how much
// value may be moved per run and in total, until when, how far the position
// must drift first, and the most a run may cost relative to what it corrects.
// The executor enforces all of it on chain, on the RESULT of the trades.
// -----------------------------------------------------------------------------

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDRESS_RE = /^0x0{40}$/i;
const ZERO32 = `0x${'0'.repeat(64)}` as Hex;
const ZERO = BigInt(0);
const ONE = BigInt(1);
const BPS = BigInt(10_000);
const E36 = BigInt(10) ** BigInt(36);

export const REBALANCE_DOMAIN = Object.freeze({ name: 'BagRebalanceExecutor', version: '1' });
export const REBALANCE_MAX_ASSETS = 10;
export const REBALANCE_MAX_DECIMALS = 36;
export const REBALANCE_MAX_COST_BPS = 1_000;

export const REBALANCE_AUTHORIZATION_TYPES = {
  RebalanceAuthorization: [
    { name: 'owner', type: 'address' },
    { name: 'hubToken', type: 'address' },
    { name: 'allowedCaller', type: 'address' },
    { name: 'bag', type: 'BagRef' },
    { name: 'assets', type: 'ManagedAsset[]' },
    { name: 'limits', type: 'Limits' },
    { name: 'route', type: 'Route' },
    { name: 'nonce', type: 'uint256' },
  ],
  BagRef: DCA_AUTHORIZATION_TYPES.BagRef,
  Limits: [
    { name: 'maxPerRunUsd', type: 'uint256' },
    { name: 'maxTotalUsd', type: 'uint256' },
    { name: 'maxRuns', type: 'uint32' },
    { name: 'startsAt', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'cooldownSeconds', type: 'uint64' },
    { name: 'minDriftBps', type: 'uint16' },
    { name: 'maxCostBps', type: 'uint16' },
    { name: 'maxAgeSeconds', type: 'uint32' },
  ],
  ManagedAsset: [
    { name: 'asset', type: 'address' },
    { name: 'symbol', type: 'string' },
    { name: 'weightBps', type: 'uint16' },
    { name: 'decimals', type: 'uint8' },
    { name: 'priceFeed', type: 'address' },
    { name: 'reserveRaw', type: 'uint256' },
  ],
  Route: DCA_AUTHORIZATION_TYPES.Route,
} as const;

export const REBALANCE_REVOCATION_TYPES = {
  Revocation: [
    { name: 'owner', type: 'address' },
    { name: 'authorizationId', type: 'bytes32' },
  ],
} as const;

/** BagRebalanceExecutor ABI. contracts/test/BagRebalanceExecutor.test.ts checks it against the build. */
export const REBALANCE_EXECUTOR_ABI = parseAbi([
  'struct BagRef { bytes32 bagId; uint256 bagVersion; bytes32 compositionHash; bytes32 definitionHash; bytes32 strategyId; uint32 strategyVersion; }',
  'struct ManagedAsset { address asset; string symbol; uint16 weightBps; uint8 decimals; address priceFeed; uint256 reserveRaw; }',
  'struct Limits { uint256 maxPerRunUsd; uint256 maxTotalUsd; uint32 maxRuns; uint64 startsAt; uint64 expiresAt; uint64 cooldownSeconds; uint16 minDriftBps; uint16 maxCostBps; uint32 maxAgeSeconds; }',
  'struct Route { address adapter; address swapRouter; }',
  'struct RebalanceAuthorization { address owner; address hubToken; address allowedCaller; BagRef bag; ManagedAsset[] assets; Limits limits; Route route; uint256 nonce; }',
  'struct Trade { uint256 assetIndex; uint256 amount; uint256 minOut; bytes route; }',
  'struct RunParams { bytes32 authorizationId; uint64 deadline; Trade[] sells; Trade[] buys; }',
  'struct RunState { uint32 runs; uint64 lastRunAt; bool revoked; uint256 soldUsd; }',
  'function execute(RebalanceAuthorization a, RunParams r, bytes ownerSignature) returns (uint256 executionIndex)',
  'function revoke(bytes32 authorizationId)',
  'function revokeBySig(address owner, bytes32 authorizationId, bytes signature)',
  'function getState(address owner, bytes32 authorizationId) view returns (RunState)',
  'function authorizationIdOf(RebalanceAuthorization a) view returns (bytes32)',
  'function positionOf(RebalanceAuthorization a) view returns (uint256 nav, int256[] gapUsd, uint256 maxDriftBps)',
  'function chainLabel() view returns (string)',
  'function adapter() view returns (address)',
  'function swapRouter() view returns (address)',
  'function bagFactory() view returns (address)',
  'function strategyRegistry() view returns (address)',
  'event Rebalanced(address indexed owner, bytes32 indexed authorizationId, uint256 indexed executionIndex, uint256 soldUsd, uint256 correctedUsd, uint256 costUsd, uint256 driftBeforeBps, uint256 driftAfterBps)',
  'event AssetSold(address indexed owner, bytes32 indexed authorizationId, address indexed token, uint256 amountIn, uint256 hubReceived)',
  'event AssetBought(address indexed owner, bytes32 indexed authorizationId, address indexed token, uint256 hubSpent, uint256 received)',
  'event AuthorizationRevoked(address indexed owner, bytes32 indexed authorizationId)',
  'error ZeroAddress()',
  'error InvalidChainLabel()',
  'error InvalidTerms(uint256 code)',
  'error UnknownBag(bytes32 bagId)',
  'error BagChanged(uint256 version, bytes32 compositionHash)',
  'error CompositionMismatch(bytes32 signedList, bytes32 registered)',
  'error StrategyNotRegistered(bytes32 strategyId, uint32 version)',
  'error AuthorizationMismatch(bytes32 expected, bytes32 given)',
  'error InvalidOwnerSignature()',
  'error CallerNotAllowed(address caller)',
  'error RevokedAuthorization(bytes32 authorizationId)',
  'error NotDue()',
  'error Expired()',
  'error RunDeadlinePassed(uint256 deadline)',
  'error Exhausted()',
  'error BadTrade(uint256 code)',
  'error NoPosition()',
  'error DriftTooSmall(uint256 driftBps, uint256 minDriftBps)',
  'error AmountLimit(uint256 soldUsd, uint256 limitUsd)',
  'error WrongDirection(address asset)',
  'error NotWorthIt(uint256 costUsd, uint256 correctedUsd)',
  'error AssetDecimalsMismatch(address asset)',
  'error TransferMismatch(address token, uint256 expected, uint256 received)',
  'error AdapterAllowanceLeft(address token, uint256 left)',
  'error OutputBelowMinimum(address token, uint256 received, uint256 minimum)',
  'error HubLeftover(uint256 left)',
  'error BadPriceFeed(address feed)',
  'error StalePriceFeed(address feed, uint256 updatedAt)',
  'error ReentrancyGuardReentrantCall()',
  'error SafeERC20FailedOperation(address token)',
]);

export interface RebalanceAsset {
  asset: Hex;
  /** The symbol in the Bag's registered composition row. */
  symbol: string;
  weightBps: number;
  decimals: number;
  /** Chainlink token/USD feed. Every asset needs one. */
  priceFeed: Hex;
  /** Raw units of this token the wallet holds outside the position: never counted, never sold. */
  reserveRaw: bigint;
}

/** USD amounts have 18 decimals. */
export interface RebalanceLimits {
  maxPerRunUsd: bigint;
  maxTotalUsd: bigint;
  maxRuns: number;
  startsAt: bigint;
  expiresAt: bigint;
  cooldownSeconds: bigint;
  /** A run needs at least one asset this far from its target, in bps of the position. */
  minDriftBps: number;
  /** The most a run may lose to price impact and pool fees, in bps of the value it puts back in place. */
  maxCostBps: number;
  /** The oldest price feed answer accepted. */
  maxAgeSeconds: number;
}

export interface RebalanceAuthorization {
  owner: Hex;
  /** The stablecoin sales go through. */
  hubToken: Hex;
  /** The only address besides the owner that may execute. */
  allowedCaller: Hex;
  bag: { bagId: Hex; bagVersion: bigint; compositionHash: Hex; definitionHash: Hex; strategyId: Hex; strategyVersion: number };
  assets: RebalanceAsset[];
  limits: RebalanceLimits;
  route: { adapter: Hex; swapRouter: Hex };
  nonce: bigint;
}

export interface RebalanceDeployment {
  chainId: number;
  executor: Hex;
}

/** `getState(owner, id)`. */
export interface RebalanceRunState {
  runs: number;
  lastRunAt: bigint;
  revoked: boolean;
  soldUsd: bigint;
}

const fail = (message: string): never => {
  throw new BagSdkError('REBALANCE_TERMS_INVALID', message);
};
const addr = (value: string, label: string): Hex => {
  if (typeof value !== 'string' || !ADDRESS_RE.test(value) || ZERO_ADDRESS_RE.test(value)) fail(`${label} is not an address.`);
  return normalizeAddress(value) as Hex;
};
const bytes32 = (value: string, label: string): Hex => {
  if (typeof value !== 'string' || !BYTES32_RE.test(value)) fail(`${label} is not a bytes32.`);
  return value.toLowerCase() as Hex;
};

export function rebalanceAuthorizationTypedData(auth: RebalanceAuthorization, deployment: RebalanceDeployment) {
  return {
    domain: { ...REBALANCE_DOMAIN, chainId: deployment.chainId, verifyingContract: deployment.executor },
    types: REBALANCE_AUTHORIZATION_TYPES,
    primaryType: 'RebalanceAuthorization' as const,
    message: auth,
  };
}

/** The authorization id: the EIP-712 digest the owner signs. */
export function rebalanceAuthorizationId(auth: RebalanceAuthorization, deployment: RebalanceDeployment): Hex {
  return hashTypedData(rebalanceAuthorizationTypedData(auth, deployment));
}

/** A gasless revocation anyone can submit with `revokeBySig`. */
export function rebalanceRevocationTypedData(owner: string, authorizationId: string, deployment: RebalanceDeployment) {
  return {
    domain: { ...REBALANCE_DOMAIN, chainId: deployment.chainId, verifyingContract: deployment.executor },
    types: REBALANCE_REVOCATION_TYPES,
    primaryType: 'Revocation' as const,
    message: { owner: addr(owner, 'owner'), authorizationId: bytes32(authorizationId, 'authorizationId') },
  };
}

// ----------------------------------------------------------------- the contract's arithmetic

/** USD (18 decimals) of one whole token × 1e18, as the executor scales a Chainlink answer. */
export const rebalancePrice = (answer: bigint, feedDecimals: number): bigint => (answer * E36) / BigInt(10) ** BigInt(feedDecimals);

export interface RebalancePosition {
  /** What each asset's position holds, raw units, after its reserve. */
  held: bigint[];
  value: bigint[];
  nav: bigint;
  /** value − target: positive is overweight. */
  gap: bigint[];
  maxDriftBps: bigint;
  /** Value above target, summed: what a perfect rebalance would move. */
  misplaced: bigint;
}

const usdOf = (raw: bigint, price: bigint, decimals: number) => (raw * price) / BigInt(10) ** BigInt(decimals + 18);

/** The position at `prices` (from `rebalancePrice`), exactly as the executor values it. */
export function rebalancePosition(assets: readonly Pick<RebalanceAsset, 'weightBps' | 'decimals' | 'reserveRaw'>[], balances: readonly bigint[], prices: readonly bigint[]): RebalancePosition {
  const held = assets.map((a, i) => (balances[i] > a.reserveRaw ? balances[i] - a.reserveRaw : ZERO));
  const value = assets.map((a, i) => usdOf(held[i], prices[i], a.decimals));
  const nav = value.reduce((x, y) => x + y, ZERO);
  let maxDriftBps = ZERO;
  let misplaced = ZERO;
  const gap = assets.map((a, i) => {
    const g = value[i] - (nav * BigInt(a.weightBps)) / BPS;
    if (g > ZERO) misplaced += g;
    const drift = nav === ZERO ? ZERO : ((g < ZERO ? -g : g) * BPS) / nav;
    if (drift > maxDriftBps) maxDriftBps = drift;
    return g;
  });
  return { held, value, nav, gap, maxDriftBps, misplaced };
}

export type RebalanceDueState = 'REVOKED' | 'COMPLETED' | 'EXPIRED' | 'SCHEDULED' | 'COOLDOWN' | 'DUE';

/** Whether a run is allowed at block time `t` by the calendar and counters (drift and cost are judged separately). */
export function rebalanceRunDue(limits: RebalanceLimits, st: RebalanceRunState, t: bigint): { state: RebalanceDueState; nextDueAt: bigint | null } {
  if (st.revoked) return { state: 'REVOKED', nextDueAt: null };
  if (st.runs >= limits.maxRuns || st.soldUsd >= limits.maxTotalUsd) return { state: 'COMPLETED', nextDueAt: null };
  if (t >= limits.expiresAt) return { state: 'EXPIRED', nextDueAt: null };
  if (t < limits.startsAt) return { state: 'SCHEDULED', nextDueAt: limits.startsAt };
  if (st.runs > 0 && t < st.lastRunAt + limits.cooldownSeconds) {
    const next = st.lastRunAt + limits.cooldownSeconds;
    return next >= limits.expiresAt ? { state: 'EXPIRED', nextDueAt: null } : { state: 'COOLDOWN', nextDueAt: next };
  }
  return { state: 'DUE', nextDueAt: null };
}

/** Sizes of one rebalance, before routing. `sells` are raw asset units, `buys` are bps of the hub proceeds. */
export interface RebalancePlan {
  sells: { assetIndex: number; amount: bigint }[];
  buys: { assetIndex: number; amount: bigint }[];
}

/**
 * Sells every overweight asset down to its target and shares the proceeds between the underweight ones by how much
 * each is missing. When that is more than `maxSoldUsd`, everything shrinks in proportion. Gaps under `minTradeUsd`
 * are left alone. Null when there is nothing to do.
 */
export function planRebalance(assets: readonly Pick<RebalanceAsset, 'decimals'>[], position: RebalancePosition, prices: readonly bigint[], maxSoldUsd: bigint, minTradeUsd: bigint = ZERO): RebalancePlan | null {
  const pick = (sign: 1 | -1) => position.gap.map((g, assetIndex) => ({ assetIndex, usd: sign === 1 ? g : -g })).filter((x) => x.usd > ZERO && x.usd >= minTradeUsd);
  const over = pick(1);
  const under = pick(-1);
  if (!over.length || !under.length) return null;
  const sum = (xs: { usd: bigint }[]) => xs.reduce((s, x) => s + x.usd, ZERO);
  const missing = sum(under);
  // Skipped small gaps must not push the rest past its target.
  const limit = maxSoldUsd < missing ? maxSoldUsd : missing;
  const total = sum(over);
  const sells = over
    .map(({ assetIndex, usd }) => {
      const share = total > limit ? (usd * limit) / total : usd;
      const raw = (share * BigInt(10) ** BigInt(assets[assetIndex].decimals + 18)) / prices[assetIndex];
      return { assetIndex, amount: raw > position.held[assetIndex] ? position.held[assetIndex] : raw };
    })
    .filter((s) => s.amount > ZERO);
  const buys = under.map(({ assetIndex, usd }) => ({ assetIndex, amount: (usd * BPS) / missing })).filter((b) => b.amount > ZERO);
  if (!sells.length || !buys.length) return null;
  // The largest purchase takes the rounding, so the shares are whole.
  const largest = buys.reduce((a, b) => (b.amount > a.amount ? b : a));
  largest.amount += BPS - buys.reduce((s, b) => s + b.amount, ZERO);
  return { sells, buys };
}

export interface RebalanceWorth {
  /** Position value lost to price impact and pool fees, plus `extraCostUsd`. */
  costUsd: bigint;
  /** Value put back in place. */
  correctedUsd: bigint;
  /** costUsd in bps of correctedUsd, rounded up; null when nothing was corrected. */
  costBps: bigint | null;
}

/** What a run costs against what it corrects, by the executor's own rule. `extraCostUsd` adds e.g. network fees. */
export function rebalanceWorth(before: RebalancePosition, after: RebalancePosition, extraCostUsd: bigint = ZERO): RebalanceWorth {
  const costUsd = (before.nav > after.nav ? before.nav - after.nav : ZERO) + extraCostUsd;
  const correctedUsd = before.misplaced > after.misplaced ? before.misplaced - after.misplaced : ZERO;
  return { costUsd, correctedUsd, costBps: correctedUsd === ZERO ? null : (costUsd * BPS + correctedUsd - ONE) / correctedUsd };
}

// ----------------------------------------------------------------- terms

/** The executor's static checks (`_checkTerms`), without the on-chain reads. Returns problems; empty = none. */
export function checkRebalanceTerms(auth: RebalanceAuthorization): string[] {
  const p: string[] = [];
  const venue = [auth.route.adapter, auth.route.swapRouter].map((x) => x.toLowerCase());
  const bad = (x: string) => ZERO_ADDRESS_RE.test(x) || venue.includes(x.toLowerCase());
  if (bad(auth.owner)) p.push('owner is zero or a contract of the route');
  if (bad(auth.hubToken)) p.push('hubToken is zero or a contract of the route');
  if (ZERO_ADDRESS_RE.test(auth.allowedCaller)) p.push('allowedCaller is required (the keeper address)');
  const l = auth.limits;
  if (l.startsAt <= ZERO || l.expiresAt <= l.startsAt || !Number.isInteger(l.maxRuns) || l.maxRuns < 1 || l.cooldownSeconds <= ZERO) p.push('the period, run count or cooldown is invalid');
  if (l.maxPerRunUsd <= ZERO || l.maxTotalUsd < l.maxPerRunUsd) p.push('maxTotalUsd must be at least maxPerRunUsd, and both positive');
  if (!Number.isInteger(l.minDriftBps) || l.minDriftBps < 1 || l.minDriftBps >= 10_000) p.push('minDriftBps must be 1–9999');
  if (!Number.isInteger(l.maxCostBps) || l.maxCostBps < 1 || l.maxCostBps > REBALANCE_MAX_COST_BPS) p.push(`maxCostBps must be 1–${REBALANCE_MAX_COST_BPS}`);
  if (!Number.isInteger(l.maxAgeSeconds) || l.maxAgeSeconds < 1 || l.maxAgeSeconds > 0xffffffff) p.push('maxAgeSeconds must be positive');
  if (auth.assets.length < 2 || auth.assets.length > REBALANCE_MAX_ASSETS) p.push(`2–${REBALANCE_MAX_ASSETS} assets`);
  const seen = new Set<string>();
  let weights = 0;
  for (const a of auth.assets) {
    const k = a.asset.toLowerCase();
    if (bad(k) || k === auth.hubToken.toLowerCase()) p.push(`asset ${a.asset} is not allowed`);
    if (seen.has(k)) p.push(`asset ${a.asset} is duplicated`);
    seen.add(k);
    if (!Number.isInteger(a.weightBps) || a.weightBps <= 0) p.push(`weight of ${a.asset} must be positive`);
    if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > REBALANCE_MAX_DECIMALS) p.push(`decimals of ${a.asset} must be 0–${REBALANCE_MAX_DECIMALS}`);
    if (ZERO_ADDRESS_RE.test(a.priceFeed)) p.push(`${a.symbol} has no price feed`);
    if (a.reserveRaw < ZERO) p.push(`reserveRaw of ${a.asset} cannot be negative`);
    if (!/^[^:|]+$/.test(a.symbol) || new TextEncoder().encode(a.symbol).length > 64) p.push(`symbol ${JSON.stringify(a.symbol)} cannot be a composition field`);
    weights += a.weightBps;
  }
  if (weights !== 10_000) p.push('weights must sum to 10000');
  if (auth.bag.definitionHash === ZERO32 || auth.bag.compositionHash === ZERO32) p.push('BAG hashes must be set');
  if (auth.bag.strategyId === ZERO32 && auth.bag.strategyVersion !== 0) p.push('strategyVersion without strategyId');
  return p;
}

export interface RebalanceTermsInput {
  bag: BagDocument;
  owner: string;
  hubToken: string;
  allowedCaller: string;
  registry: { bagId: string; bagVersion: bigint | number; compositionHash: string; strategyId?: string | null; strategyVersion?: number | null };
  /** Token/USD Chainlink feed of every asset, by address (any case). */
  priceFeeds: Record<string, string>;
  /** Raw units held outside the position, by address (any case). Missing = 0. */
  reserves?: Record<string, bigint>;
  limits: RebalanceLimits;
  route: { adapter: string; swapRouter: string };
  nonce: bigint;
}

/** Builds the authorization a user signs from the Bag's registered composition. Throws REBALANCE_TERMS_INVALID. */
export function buildRebalanceAuthorization(input: RebalanceTermsInput): RebalanceAuthorization {
  const { bag } = input;
  const validation = validateBag(bag);
  if (!validation.valid) fail(`the bag.json is not valid: ${validation.errors.map((e) => e.code).join(', ')}.`);
  const registered = dcaRegisteredAssets(bag) ?? fail('every asset needs its symbol in metadata: the Bag composition is keyed by symbol.');
  const find = <T>(map: Record<string, T> | undefined, asset: string) => Object.entries(map ?? {}).find(([k]) => k.toLowerCase() === asset)?.[1];
  const assets = registered.map((a): RebalanceAsset => {
    if (isNativeToken(a.asset)) fail('native-token basket assets are not supported.');
    const feed = find(input.priceFeeds, a.asset) ?? fail(`${a.symbol} has no price feed: automatic rebalancing needs one for every asset.`);
    return { ...a, priceFeed: addr(feed, `price feed of ${a.symbol}`), reserveRaw: find(input.reserves, a.asset) ?? ZERO };
  });
  const compositionHash = bytes32(input.registry.compositionHash, 'registry.compositionHash');
  if (dcaCompositionHash(bag.definition.chain, assets) !== compositionHash) fail('the bag.json assets do not reproduce registry.compositionHash: this document is not the registered content of that Bag version.');
  const strategyId = input.registry.strategyId ? bytes32(input.registry.strategyId, 'registry.strategyId') : ZERO32;
  const auth: RebalanceAuthorization = {
    owner: addr(input.owner, 'owner'),
    hubToken: addr(input.hubToken, 'hubToken'),
    allowedCaller: addr(input.allowedCaller, 'allowedCaller'),
    bag: {
      bagId: bytes32(input.registry.bagId, 'registry.bagId'),
      bagVersion: BigInt(input.registry.bagVersion),
      compositionHash,
      definitionHash: computeDefinitionHash(bag.definition) as Hex,
      strategyId,
      strategyVersion: strategyId === ZERO32 ? 0 : Number(input.registry.strategyVersion ?? 0),
    },
    assets,
    limits: { ...input.limits },
    route: { adapter: addr(input.route.adapter, 'route.adapter'), swapRouter: addr(input.route.swapRouter, 'route.swapRouter') },
    nonce: input.nonce,
  };
  const problems = checkRebalanceTerms(auth);
  if (problems.length) fail(problems.join('; '));
  return auth;
}
