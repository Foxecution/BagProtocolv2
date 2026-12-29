import type { SupabaseClient } from '@supabase/supabase-js';
import { encodeFunctionData, erc20Abi, parseUnits, type Hex } from 'viem';
import { BagSdkError } from '@/packages/bag-sdk/src/errors';
import { splitByWeight } from '@/packages/bag-sdk/src/split';
import { buildDcaAuthorization, dcaAuthorizationId, DCA_EXECUTOR_ABI, dcaRegisteredAssets, dcaValueCondition, type DcaAuthorization } from '@/packages/bag-sdk/src/dca';
import { buildRebalanceAuthorization, REBALANCE_EXECUTOR_ABI, rebalanceAuthorizationId, rebalancePosition, type RebalanceAuthorization } from '@/packages/bag-sdk/src/rebalance';
import { BAG_CHAINS } from '@/lib/config/chains';
import { getBagById } from '@/lib/server/bag-repo';
import { getDeployment } from '@/lib/server/bag-deployment-repo';
import { buildBagJson, loadStrategyVersionRows } from '@/lib/server/strategy-api';
import { routeBasket } from '@/lib/dca/keeper/chain';
import { feedPrices } from '@/lib/rebalance/keeper';
import { FEED_MAX_AGE_SECONDS } from './config';
import { readExecutor, type AutomationChain, type ExecutorFacts } from './chain';
import type { AutomationStore, DcaPlan, Plan, PlanKind } from './store';

// -----------------------------------------------------------------------------
// The terms an owner signs, built on the server from the Bag's on-chain content
// and the owner's own limits, and checked again when the signature comes back.
// -----------------------------------------------------------------------------

/** A refusal the owner can read. */
export class AutomationRefusal extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}
const refuse = (message: string, status?: number): never => {
  throw new AutomationRefusal(message, status);
};

export const PERIODS = { DAILY: 86_400, WEEKLY: 604_800, BIWEEKLY: 1_209_600, MONTHLY: 2_592_000 } as const;
export type Period = keyof typeof PERIODS;

export interface DcaInput {
  /** Decimal stablecoin amount per purchase. */
  amountPerRun: string;
  runs: number;
  period: Period;
  /** Buying on a calendar: a purchase is skipped when any asset costs more than this above today's price. */
  priceLimitPercent?: number;
  /** Buying at a price: only when the Bag as a whole costs this much less than today, at most once per `period`. */
  priceDropPercent?: number;
  /** Buying at a price: how long to wait for it. */
  days?: number;
}

export interface RebalanceInput {
  /** Decimal USD. */
  maxPerRunUsd: string;
  maxTotalUsd: string;
  days: number;
  minDriftPercent: number;
  maxCostPercent: number;
  cooldownHours: number;
}

const DAY = 86_400;
const MAX_DAYS = 366;
const MIN_RUN_AMOUNT = 1;
/** Buying at a price: no single asset may cost more than this above its price when the plan was made. */
const PRICE_PLAN_LIMIT_BPS = 2_000;
/** Against each Chainlink feed: the most a purchase may deliver below the feed's value. */
const GUARD_BPS = 300;
const BPS = BigInt(10_000);
const E18 = BigInt(10) ** BigInt(18);

const integer = (v: unknown, min: number, max: number, label: string): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : refuse(`${label} must be a whole number from ${min} to ${max}.`, 400);
const percentBps = (v: unknown, min: number, max: number, label: string): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.round(v * 100) : refuse(`${label} must be from ${min}% to ${max}%.`, 400);
function amount(v: unknown, decimals: number, label: string): bigint {
  if (typeof v !== 'string' || !/^\d{1,12}(\.\d+)?$/.test(v) || (v.split('.')[1]?.length ?? 0) > decimals) return refuse(`${label} is not a valid amount.`, 400);
  return parseUnits(v, decimals);
}

export interface AutomationContext {
  chain: AutomationChain;
  bagId: string;
  owner: Hex;
  executor: Hex;
  facts: ExecutorFacts;
  bag: ReturnType<typeof buildBagJson>;
  assets: NonNullable<ReturnType<typeof dcaRegisteredAssets>>;
  registry: { bagId: Hex; bagVersion: number; compositionHash: Hex; strategyId: Hex | null; strategyVersion: number | null };
}

/** The Bag as it is on chain now, for an executor of `kind`. Refuses a Bag automation cannot hold to its registered content. */
export async function automationContext(admin: SupabaseClient, chain: AutomationChain, kind: PlanKind, session: { walletAddress: string }, bagId: string): Promise<AutomationContext> {
  const { config } = chain;
  const executor = kind === 'DCA' ? config.dca : config.rebalance;
  if (!executor) return refuse('This is not available on this network yet.', 404);
  const bag = await getBagById(admin, bagId);
  if (!bag || bag.status !== 'ACTIVE' || bag.chain !== config.chain) return refuse('Bag not found.', 404);
  const [rows, deployment, facts] = await Promise.all([loadStrategyVersionRows(admin, bag.id), getDeployment(admin, bag.id, bag.chain), readExecutor(chain.publicClient, config.chain, executor)]);
  const row = rows.find((r) => r.id === bag.currentVersionId);
  if (!row || deployment?.status !== 'DEPLOYED' || !deployment.onChainBagId) return refuse('This Bag is not on-chain yet.');
  const version = deployment.onChainVersion ?? 1;
  if (!row.onchain_composition_hash || row.onchain_version !== version) return refuse('The current version of this Bag is not on-chain yet. Its creator has to publish it first.');
  if (deployment.factoryAddress?.toLowerCase() !== facts.bagFactory.toLowerCase()) return refuse('This Bag was created with an older contract that automation does not support.');
  const doc = buildBagJson(bag, row);
  if (doc.definition.assets.some((a) => a.chain && a.chain !== config.chain)) return refuse('Automation supports Bags whose assets are all on one network.');
  const assets = dcaRegisteredAssets(doc as never) ?? refuse('This Bag has an asset without a symbol.');
  const r = row.registration;
  const registered = doc.commitments.registry.status === 'REGISTERED' && r?.registry_address.toLowerCase() === facts.strategyRegistry.toLowerCase();
  return {
    chain, bagId: bag.id, owner: session.walletAddress.toLowerCase() as Hex, executor: executor.address, facts, bag: doc, assets,
    registry: {
      bagId: deployment.onChainBagId, bagVersion: version, compositionHash: row.onchain_composition_hash as Hex,
      strategyId: registered ? (r!.registry_strategy_id as Hex) : null, strategyVersion: registered ? r!.version : null,
    },
  };
}

const sdk = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    if (e instanceof BagSdkError) return refuse(e.message.replace(/^\[?[A-Z_]+\]?:?\s*/, ''));
    throw e;
  }
};

interface DcaTerms {
  amountPerRun: bigint;
  runs: number;
  periodSeconds: bigint;
  startsAt: bigint;
  maxPriceRaw: Record<string, bigint>;
  nonce: bigint;
  /** Only a plan that waits for a price has these. */
  condition?: { minValueBps: number; expiresAt: bigint };
}

function dcaAuthorization(c: AutomationContext, t: DcaTerms): DcaAuthorization {
  const { stable, feeds, keeper } = c.chain.config;
  return sdk(() =>
    buildDcaAuthorization({
      bag: c.bag as never, owner: c.owner, inputToken: stable.address, inputTokenDecimals: stable.decimals, allowedCaller: keeper, registry: c.registry,
      amountPerRunRaw: t.amountPerRun, runs: t.runs, totalBudgetRaw: t.amountPerRun * BigInt(t.runs), startsAt: t.startsAt, periodSeconds: t.periodSeconds,
      maxPriceRaw: t.maxPriceRaw, route: c.facts, priceFeeds: { feeds, maxDeviationBps: GUARD_BPS, maxAgeSeconds: FEED_MAX_AGE_SECONDS }, nonce: t.nonce, ...t.condition,
    }),
  );
}

const newNonce = () => BigInt(`0x${crypto.randomUUID().replace(/-/g, '')}`);

export async function prepareDca(c: AutomationContext, input: DcaInput, nowSeconds: number): Promise<DcaAuthorization> {
  const { stable, chain } = c.chain.config;
  const amountPerRun = amount(input.amountPerRun, stable.decimals, 'The amount per purchase');
  if (amountPerRun < parseUnits(String(MIN_RUN_AMOUNT), stable.decimals)) refuse(`The smallest automatic purchase is ${MIN_RUN_AMOUNT} ${stable.symbol}.`, 400);
  const period = PERIODS[input.period] ?? refuse('Choose how often to buy.', 400);
  const dropBps = input.priceDropPercent === undefined ? null : percentBps(input.priceDropPercent, 1, 90, 'The price drop');
  const days = dropBps === null ? MAX_DAYS : integer(input.days, 1, MAX_DAYS, 'The number of days');
  const runs = integer(input.runs, 1, Math.max(1, Math.floor((days * DAY) / period)), 'The number of purchases');
  const limitBps = BigInt(dropBps === null ? percentBps(input.priceLimitPercent, 1, 100, 'The price limit') : PRICE_PLAN_LIMIT_BPS);
  const routes = c.chain.routesFor(c.facts.swapRouter) ?? refuse('No route search is available for this network.', 503);
  // The price limit starts from what this purchase would really pay now, pool fees included.
  const legs = splitByWeight(amountPerRun, { assets: c.assets.map((a) => ({ chain: chain as 'robinhood', address: a.asset, decimals: a.decimals, weightBps: a.weightBps })) });
  const maxPriceRaw: Record<string, bigint> = {};
  const swaps = c.assets.map((a) => ({ tokenIn: stable.address, tokenOut: a.asset, amountIn: legs.get(`${chain}:${a.asset.toLowerCase()}`)! }));
  const found = await routeBasket(routes, swaps);
  const quotes = c.assets.map((a, i) => {
    const out = found[i]?.amountOut || refuse(`${a.symbol} cannot be bought for this amount right now.`);
    maxPriceRaw[a.asset] = (swaps[i].amountIn * BigInt(10) ** BigInt(a.decimals) * (BPS + limitBps)) / (out * BPS) + BigInt(1);
    return out;
  });
  const condition = dropBps === null ? undefined : {
    minValueBps: sdk(() => dcaValueCondition(c.assets.map((a) => ({ decimals: a.decimals, maxPriceRaw: maxPriceRaw[a.asset] })), amountPerRun, quotes, dropBps)),
    expiresAt: BigInt(nowSeconds + days * DAY),
  };
  return dcaAuthorization(c, { amountPerRun, runs, periodSeconds: BigInt(period), startsAt: BigInt(nowSeconds), maxPriceRaw, nonce: newNonce(), condition });
}

/** How much cheaper than at signing a price plan waits for, or null for a calendar plan. */
export const priceDropBps = (minValueBps: number): number | null => (minValueBps === 0 ? null : Math.round((1 - (10_000 + PRICE_PLAN_LIMIT_BPS) / minValueBps) * 1_000) * 10);

/** Rebuilds the submitted terms from this server's own facts: anything the owner was not shown makes the id differ. */
export function checkSubmittedDca(c: AutomationContext, a: DcaAuthorization, nowSeconds: number): DcaAuthorization {
  const s = a.schedule;
  if (!(Object.values(PERIODS) as number[]).includes(Number(s.periodSeconds)) || (s.minValueBps > 0 ? s.expiresAt - s.startsAt : s.periodSeconds * BigInt(s.maxRuns)) > BigInt(MAX_DAYS * DAY)) refuse('These terms are not ones BAG offers.', 400);
  fresh(s.startsAt, nowSeconds);
  const rebuilt = dcaAuthorization(c, {
    amountPerRun: s.amountPerRun, runs: s.maxRuns, periodSeconds: s.periodSeconds, startsAt: s.startsAt, nonce: a.nonce,
    maxPriceRaw: Object.fromEntries(a.assets.map((x) => [x.asset, x.maxPriceRaw])),
    condition: s.minValueBps > 0 ? { minValueBps: s.minValueBps, expiresAt: s.expiresAt } : undefined,
  });
  const d = { chainId: c.chain.config.chainId, executor: c.executor };
  if (dcaAuthorizationId(rebuilt, d) !== dcaAuthorizationId(a, d)) refuse('These terms are not the ones BAG prepared. Start again.', 400);
  return rebuilt;
}

const fresh = (startsAt: bigint, now: number) => {
  if (startsAt > BigInt(now + 600) || startsAt < BigInt(now - 3600)) refuse('This took too long to sign. Start again.', 400);
};

/** The tokens a rebalance may pass through: the stablecoin, or wrapped ETH. Never one the Bag holds: it could not be told apart. */
function rebalanceHubs(c: AutomationContext): Hex[] {
  const { chain, stable } = c.chain.config;
  const held = new Set(c.assets.map((a) => a.asset.toLowerCase()));
  return [stable.address, BAG_CHAINS[chain].wrappedNativeAddress as Hex | null].filter((h): h is Hex => !!h && !held.has(h.toLowerCase()));
}

/**
 * The hub that loses least: a tenth of the limit per run goes from each asset to the hub and back on paper. Tokens that
 * trade against ETH then skip the ETH/stablecoin pool twice. Measured as distance from an even trade, so a hub whose
 * pools disagree about its price does not look like a bargain.
 */
async function cheapestHub(c: AutomationContext, maxPerRunUsd: bigint, nowSeconds: number): Promise<Hex> {
  const hubs = rebalanceHubs(c);
  if (hubs.length === 0) return refuse('This Bag holds both tokens a rebalance could pass through.');
  const routes = c.chain.routesFor(c.facts.swapRouter);
  const feeds = c.assets.map((a) => c.chain.config.rebalanceFeeds[a.asset.toLowerCase()]);
  if (hubs.length === 1 || !routes || feeds.some((f) => !f)) return hubs[0];
  const prices = await feedPrices(c.chain.publicClient, feeds, FEED_MAX_AGE_SECONDS, BigInt(nowSeconds));
  if (!prices) return hubs[0];
  const samples = c.assets.map((a, i) => (maxPerRunUsd * BigInt(10) ** BigInt(a.decimals)) / (BigInt(10) * prices[i]) || BigInt(1));
  const loss = await Promise.all(hubs.map(async (hub) => {
    const each = await Promise.all(c.assets.map(async (a, i) => {
      const out = await routes(a.asset, hub, samples[i]);
      const back = out && out.amountOut > BigInt(0) ? await routes(hub, a.asset, out.amountOut) : null;
      if (!back) return null;
      const gap = samples[i] - back.amountOut;
      return ((gap < BigInt(0) ? -gap : gap) * E18) / samples[i];
    }));
    return each.reduce<bigint | null>((sum, x) => (sum === null || x === null ? null : sum + x), BigInt(0));
  }));
  return hubs.reduce((best, _, i) => (loss[i] !== null && (loss[best] === null || loss[i]! < loss[best]!) ? i : best), 0) === 1 ? hubs[1] : hubs[0];
}

function rebalanceAuthorization(c: AutomationContext, hubToken: Hex, limits: RebalanceAuthorization['limits'], reserves: Record<string, bigint>, nonce: bigint): RebalanceAuthorization {
  const { rebalanceFeeds, keeper } = c.chain.config;
  return sdk(() => buildRebalanceAuthorization({ bag: c.bag as never, owner: c.owner, hubToken, allowedCaller: keeper, registry: c.registry, priceFeeds: rebalanceFeeds, reserves, limits, route: c.facts, nonce }));
}

/** What this Bag's position holds by BAG's books, per asset (lowercase). */
export async function trackedHoldings(admin: SupabaseClient, userId: string, bagId: string, chain: string): Promise<Map<string, bigint>> {
  const { data, error } = await admin.from('bag_investor_holdings').select('address, quantity_raw').eq('user_id', userId).eq('bag_id', bagId).eq('chain', chain);
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as { address: string; quantity_raw: string }[]).map((r) => [r.address.toLowerCase(), BigInt(r.quantity_raw)]));
}

export const walletBalances = (chain: AutomationChain, owner: Hex, tokens: readonly Hex[]): Promise<bigint[]> =>
  Promise.all(tokens.map((address) => chain.publicClient.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })));

export async function prepareRebalancePlan(admin: SupabaseClient, c: AutomationContext, userId: string, input: RebalanceInput, nowSeconds: number): Promise<RebalanceAuthorization> {
  const maxPerRunUsd = amount(input.maxPerRunUsd, 18, 'The limit per rebalance');
  const maxTotalUsd = amount(input.maxTotalUsd, 18, 'The total limit');
  if (maxPerRunUsd < BigInt(MIN_RUN_AMOUNT) * E18) refuse(`The smallest limit per rebalance is $${MIN_RUN_AMOUNT}.`, 400);
  if (maxTotalUsd < maxPerRunUsd) refuse('The total limit must be at least the limit per rebalance.', 400);
  const days = integer(input.days, 1, MAX_DAYS, 'The number of days');
  const cooldownHours = integer(input.cooldownHours, 1, 24 * 90, 'The wait between rebalances');
  const minDriftBps = percentBps(input.minDriftPercent, 1, 50, 'The drift');
  const maxCostBps = percentBps(input.maxCostPercent, 0.1, 10, 'The cost limit');
  const [tracked, balances] = await Promise.all([
    trackedHoldings(admin, userId, c.bagId, c.chain.config.chain),
    walletBalances(c.chain, c.owner, c.assets.map((a) => a.asset)),
  ]);
  if (![...tracked.values()].some((x) => x > BigInt(0))) refuse('You do not hold this Bag yet. Buy it first.');
  const away = c.assets.find((a, i) => {
    const held = tracked.get(a.asset.toLowerCase()) ?? BigInt(0);
    return balances[i] + held / BigInt(1000) < held;
  });
  if (away) refuse(`Part of this position's ${away.symbol} is not in your wallet. If it is earning in Aave, withdraw it first.`);
  // Whatever else the wallet holds of these tokens is not part of this position.
  const reserves = Object.fromEntries(c.assets.map((a, i) => {
    const held = tracked.get(a.asset.toLowerCase()) ?? BigInt(0);
    return [a.asset, balances[i] > held ? balances[i] - held : BigInt(0)];
  }));
  return rebalanceAuthorization(c, await cheapestHub(c, maxPerRunUsd, nowSeconds), {
    maxPerRunUsd, maxTotalUsd, maxRuns: Math.ceil((days * 24) / cooldownHours), startsAt: BigInt(nowSeconds), expiresAt: BigInt(nowSeconds + days * DAY),
    cooldownSeconds: BigInt(cooldownHours * 3600), minDriftBps, maxCostBps, maxAgeSeconds: FEED_MAX_AGE_SECONDS,
  }, reserves, newNonce());
}

export function checkSubmittedRebalance(c: AutomationContext, a: RebalanceAuthorization, nowSeconds: number): RebalanceAuthorization {
  const l = a.limits;
  if (l.expiresAt - l.startsAt > BigInt(MAX_DAYS * DAY) || l.cooldownSeconds < BigInt(3600) || l.maxAgeSeconds !== FEED_MAX_AGE_SECONDS) refuse('These terms are not ones BAG offers.', 400);
  fresh(l.startsAt, nowSeconds);
  const hub = rebalanceHubs(c).find((h) => h.toLowerCase() === a.hubToken.toLowerCase()) ?? refuse('These terms are not ones BAG offers.', 400);
  const rebuilt = rebalanceAuthorization(c, hub, l, Object.fromEntries(a.assets.map((x) => [x.asset, x.reserveRaw])), a.nonce);
  const d = { chainId: c.chain.config.chainId, executor: c.executor };
  if (rebalanceAuthorizationId(rebuilt, d) !== rebalanceAuthorizationId(a, d)) refuse('These terms are not the ones BAG prepared. Start again.', 400);
  return rebuilt;
}

export interface Approval {
  token: Hex;
  symbol: string;
  spender: Hex;
  amountRaw: bigint;
}

/** Exactly the budget still open on this executor, never unlimited: this plan's plus the owner's other active ones. */
export async function dcaApprovals(store: AutomationStore, userId: string, a: DcaAuthorization, id: Hex, executor: Hex, symbol: string, spentOf: (plan: DcaPlan) => Promise<bigint>): Promise<Approval[]> {
  const others = (await store.forUser(userId)).filter((p): p is DcaPlan => p.kind === 'DCA' && p.active && p.id !== id.toLowerCase() && p.executor === executor && p.authorization.owner.toLowerCase() === a.owner.toLowerCase() && p.authorization.inputToken.toLowerCase() === a.inputToken.toLowerCase());
  let amountRaw = a.schedule.totalBudget;
  for (const p of others) amountRaw += p.authorization.schedule.totalBudget - (await spentOf(p));
  return [{ token: a.inputToken, symbol, spender: executor, amountRaw }];
}

/** Every asset of the Bag may have to be sold: each is approved for at most the total limit, at today's price plus a quarter. */
export async function rebalanceApprovals(store: AutomationStore, chain: AutomationChain, userId: string, a: RebalanceAuthorization, id: Hex, executor: Hex): Promise<Approval[]> {
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  const plans = [a, ...(await store.forUser(userId)).filter((p) => p.kind === 'REBALANCE' && p.active && p.id !== id.toLowerCase() && p.executor === executor && same(p.authorization.owner, a.owner)).map((p) => p.authorization as RebalanceAuthorization)];
  const now = (await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp;
  const prices = (await feedPrices(chain.publicClient, a.assets.map((x) => x.priceFeed), a.limits.maxAgeSeconds, now)) ?? refuse('A price is not available right now. Try again later.', 503);
  return a.assets.map((x, i) => {
    const usd = plans.filter((p) => p.assets.some((y) => same(y.asset, x.asset))).reduce((sum, p) => sum + p.limits.maxTotalUsd, BigInt(0));
    return { token: x.asset, symbol: x.symbol, spender: executor, amountRaw: (usd * BigInt(125) * BigInt(10) ** BigInt(x.decimals + 18)) / (BigInt(100) * prices[i]) };
  });
}

/** The position now, by the executor's own arithmetic. Null when a price is missing. */
export async function currentPosition(chain: AutomationChain, a: RebalanceAuthorization) {
  const now = (await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp;
  const prices = await feedPrices(chain.publicClient, a.assets.map((x) => x.priceFeed), a.limits.maxAgeSeconds, now);
  return prices && rebalancePosition(a.assets, await walletBalances(chain, a.owner, a.assets.map((x) => x.asset)), prices);
}

export interface PreparedTransaction {
  to: Hex;
  data: Hex;
  value: '0';
  chainId: number;
}

/** The on-chain end of a plan: nobody, BAG included, can use the signature after it. */
export function revokeTransaction(plan: Plan): PreparedTransaction {
  const data = encodeFunctionData({ abi: plan.kind === 'DCA' ? DCA_EXECUTOR_ABI : REBALANCE_EXECUTOR_ABI, functionName: 'revoke', args: [plan.id] });
  return { to: plan.executor, data, value: '0', chainId: plan.chainId };
}
