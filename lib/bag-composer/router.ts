import { zeroAddress, type Hex } from 'viem';
import type { Hop } from './abi';
import { ALLOWED_V4_HOOKS, V4_STANDARD_POOLS, V4_VENUE, type ComposerVenues, type OwnComposerChain } from './config';
import type { QuoteRoutes, RouteQuery } from './quoter';

// -----------------------------------------------------------------------------
// Best-route search, same chain. For each swap:
//   1. every known pool of the pair, and every route through WETH and/or the
//      chain's stablecoin, is quoted live on chain at the real size;
//   2. the best few routes that share no pool are quoted at 20/40/60/80% of the
//      size, and the order is split where that pays more than the gas of the
//      extra swap;
//   3. swaps run one after another, so one that uses a pool an earlier swap of
//      the basket already moved is searched again as it will find the pools then,
//      and the finished basket is quoted once more in order, as one transaction;
//   4. the result is sold back on paper: what is lost on the way there and back
//      is the cost of the trade, measured without any outside price.
// Swaps that share no pool are searched together, in the same few round trips to
// the node as a single swap. Step 3 adds one round trip per swap that does, and one
// for the final check.
// -----------------------------------------------------------------------------

export interface SwapRequest {
  tokenIn: Hex;
  tokenOut: Hex;
  amountIn: bigint;
}

export interface RoutePart {
  hops: Hop[];
  amountIn: bigint;
  amountOut: bigint;
}

export interface RoutePlan {
  parts: RoutePart[];
  amountOut: bigint;
  /** One-way cost of this trade (pool fees + price impact) in bps, from quoting the way back. 10000 when there is none. */
  costBps: number;
}

/** A pool outside the standard tiers, from data/bag-composer-pools.json. */
export interface ExtraPool {
  tokenA: string;
  tokenB: string;
  venue: number;
  fee: number;
  tickSpacing: number;
  hooks: string;
}

export interface RouteSearch {
  chain: OwnComposerChain;
  venues: ComposerVenues;
  quote: QuoteRoutes;
  extraPools?: readonly ExtraPool[];
  /** 1 disables splitting. */
  maxParts?: number;
  /** The swaps are alternatives, not one basket: each is priced as if the others did not happen. */
  independent?: boolean;
  /** Wei per gas. Without it an extra route has to earn a fixed share instead. */
  gasPrice?: () => Promise<bigint>;
}

const SPLIT_STEPS = 5;
const MAX_PARTS = 3;
/**
 * Gas of one more leg in BagComposer.swap, and of each pool it goes through. Measured on Uniswap's own bytecode
 * (contracts/test/BagComposer.test.ts keeps them honest). The L1 data fee of a leg is left out: on 2026-12-29 it was under 0.1%
 * of its execution cost on all three networks.
 */
export const LEG_GAS = 50_000;
export const HOP_GAS = { v3: 55_000, v4: 52_000 };
/**
 * Gas picks between routes that pay about the same. It never makes up for a pool that pays much less: on an order
 * worth less than its own gas, a nearly empty pool would otherwise win by being slightly cheaper to call.
 */
const MAX_GAS_WEIGHT_BPS = BigInt(100);
/** What an extra route has to earn when its gas cannot be valued. */
const UNKNOWN_GAS_BPS = BigInt(5);
const ZERO = BigInt(0);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Every pool worth asking for a quote between two tokens. Pools that do not exist simply quote 0. */
export function poolsBetween(search: Pick<RouteSearch, 'chain' | 'venues' | 'extraPools'>, tokenIn: Hex, tokenOut: Hex): Hop[] {
  const { venues } = search;
  const hop = (h: Partial<Hop>): Hop => ({ venue: 0, nativeEth: false, tokenOut, fee: 0, tickSpacing: 0, hooks: zeroAddress, ...h });
  const out: Hop[] = [];
  venues.factories.forEach((f, venue) => f.tiers.forEach((t) => out.push(hop(f.byTickSpacing ? { venue, tickSpacing: t } : { venue, fee: t }))));

  // A v4 pool holds ETH itself or WETH; both exist.
  const hasEthSide = same(tokenIn, venues.weth) || same(tokenOut, venues.weth);
  const ethVariants = hasEthSide ? [true, false] : [false];
  const addV4 = (fee: number, tickSpacing: number, hooks: Hex) => ethVariants.forEach((nativeEth) => out.push(hop({ venue: V4_VENUE, nativeEth, fee, tickSpacing, hooks })));
  for (const p of V4_STANDARD_POOLS) addV4(p.fee, p.tickSpacing, zeroAddress);

  for (const p of search.extraPools ?? []) {
    if (!((same(p.tokenA, tokenIn) && same(p.tokenB, tokenOut)) || (same(p.tokenA, tokenOut) && same(p.tokenB, tokenIn)))) continue;
    if (p.venue !== V4_VENUE) {
      if (p.venue < venues.factories.length) out.push(hop({ venue: p.venue, fee: p.fee, tickSpacing: p.tickSpacing }));
    } else if (same(p.hooks, zeroAddress) || ALLOWED_V4_HOOKS[search.chain].includes(p.hooks.toLowerCase())) {
      addV4(p.fee, p.tickSpacing, p.hooks as Hex);
    }
  }
  const seen = new Set<string>();
  return out.filter((h) => {
    const key = poolKey(tokenIn, h);
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/** Identifies the pool behind a hop, whichever direction it is used in. */
export function poolKey(tokenIn: string, h: Hop): string {
  return [[tokenIn, h.tokenOut].map((t) => t.toLowerCase()).sort().join('-'), h.venue, h.fee, h.tickSpacing, h.hooks.toLowerCase(), h.nativeEth].join('|');
}

function poolsOf(tokenIn: string, hops: Hop[]): string[] {
  let token = tokenIn;
  return hops.map((h) => {
    const key = poolKey(token, h);
    token = h.tokenOut;
    return key;
  });
}

/** The pools a swap pushes and which way. Only a push the same way makes a pool worse for a later swap. */
function pushes(tokenIn: string, parts: { hops: Hop[] }[]): string[] {
  return parts.flatMap((p) => poolsOf(tokenIn, p.hops).map((key, i) => `${key}>${p.hops[i].tokenOut.toLowerCase()}`));
}

/** The same pools the other way round. */
export function reverseHops(tokenIn: Hex, hops: Hop[]): Hop[] {
  const before = [tokenIn, ...hops.slice(0, -1).map((h) => h.tokenOut)];
  return hops.map((h, i) => ({ ...h, tokenOut: before[i] })).reverse();
}

interface Candidate {
  hops: Hop[];
  out: bigint;
}

/** Quotes many lists of routes in one go and gives each list back with its amounts, dead routes dropped, best first. */
async function quoteLists(quote: QuoteRoutes, lists: { tokenIn: Hex; amountIn: bigint; routes: Hop[][] }[]): Promise<Candidate[][]> {
  const queries: RouteQuery[] = lists.flatMap((l) => l.routes.map((hops) => ({ tokenIn: l.tokenIn, amountIn: l.amountIn, hops })));
  const amounts = queries.length > 0 ? await quote(queries) : [];
  let at = 0;
  return lists.map((l) =>
    l.routes
      .map((hops) => ({ hops, out: amounts[at++] }))
      .filter((c) => c.out > ZERO)
      .sort((a, b) => descending(a.out, b.out))
  );
}

/** What the search learned about one swap. */
interface Found {
  /** Best first, at the full size, as if this swap ran alone. */
  candidates: Candidate[];
  direct: Candidate[];
  hubs: { into: Candidate[]; onward: Candidate[] }[];
  /** What the gas of a leg over these pools is worth, in the output token. */
  gasCost: (hops: Hop[]) => bigint;
  /** What a route is worth when choosing between routes: its output, less its gas up to MAX_GAS_WEIGHT_BPS of the order. */
  value: (route: { hops: Hop[]; out: bigint }) => bigint;
}

const legGas = (hops: Hop[]) => hops.reduce((gas, h) => gas + (h.venue === V4_VENUE ? HOP_GAS.v4 : HOP_GAS.v3), LEG_GAS);
const descending = (a: bigint, b: bigint) => (a === b ? 0 : a > b ? -1 : 1);

/** A plan per swap; null where no pool can take the trade. The swaps must be executed in this order. Throws only when the node cannot be read. */
export async function findRoutes(search: RouteSearch, swaps: SwapRequest[]): Promise<(RoutePlan | null)[]> {
  const { quote } = search;
  const maxParts = Math.min(search.maxParts ?? MAX_PARTS, MAX_PARTS);
  const found = await findCandidates(search, swaps);
  const alone = await splitOrders(quote, swaps, found, swaps.map((s, i) => disjoint(s.tokenIn, found[i].candidates, maxParts)));
  const shared = !search.independent && sharesPool(swaps, alone);
  const parts = shared ? await planTogether(quote, swaps, found, alone, maxParts) : alone;

  // The way back.
  const wayBack = swaps.flatMap((s, i) => parts[i].map((p) => ({ tokenIn: s.tokenOut, amountIn: p.amountOut, hops: reverseHops(s.tokenIn, p.hops) })));
  const back = await quote(wayBack, shared ? wayBack.length : 0);
  let b = 0;
  const legsBack = parts.map((legs) => legs.map(() => back[b++]));
  // A pool can hold only one of its two tokens, for instance after earlier sales took all of the other. It still sells
  // well, but there is no way back through it. What the whole order fetches over the other routes is the measure then.
  const stuck = swaps.flatMap((_, i) => (legsBack[i].some((v) => v === ZERO) ? [i] : []));
  const others = stuck.length > 0 ? await quoteLists(quote, stuck.map((i) => ({ tokenIn: swaps[i].tokenOut, amountIn: outOf(parts[i]), routes: found[i].candidates.map((c) => reverseHops(swaps[i].tokenIn, c.hops)) }))) : [];
  return swaps.map((s, i) => {
    if (parts[i].length === 0) return null;
    const sameWay = legsBack[i].reduce((sum, v) => sum + v, ZERO);
    const otherWay = others[stuck.indexOf(i)]?.[0]?.out ?? ZERO;
    return { parts: parts[i], amountOut: outOf(parts[i]), costBps: oneWayCostBps(s.amountIn, otherWay > sameWay ? otherWay : sameWay) };
  });
}

const outOf = (parts: RoutePart[]) => parts.reduce((sum, p) => sum + p.amountOut, ZERO);

/** Every working route of every swap, each quoted alone at the full size. */
async function findCandidates(search: RouteSearch, swaps: SwapRequest[]): Promise<Found[]> {
  const { venues, quote } = search;
  const hubsFor = (s: SwapRequest) => [venues.stable, venues.weth].filter((h) => !same(h, s.tokenIn) && !same(h, s.tokenOut));

  // Round 1: the pair's own pools, and the way into each hub.
  const [first, gasPrice] = await Promise.all([
    quoteLists(
      quote,
      swaps.flatMap((s) => [s.tokenOut, ...hubsFor(s)].map((to) => ({ tokenIn: s.tokenIn, amountIn: s.amountIn, routes: poolsBetween(search, s.tokenIn, to).map((h) => [h]) })))
    ),
    // A gas price only decides whether splitting is worth it, so a node that does not tell it does not stop a trade.
    search.gasPrice?.().catch(() => null) ?? null,
  ]);
  let at = 0;
  const reached = swaps.map((s) => ({
    direct: first[at++],
    toHub: hubsFor(s).flatMap((hub) => {
      const into = first[at++];
      return into.length > 0 ? [{ hub, into }] : [];
    }),
  }));

  // Round 2: from each hub on to the target, and from one hub to the other.
  const legsFromHub = swaps.flatMap((s, i) =>
    reached[i].toHub.flatMap(({ hub, into }) => {
      const otherHub = hubsFor(s).find((h) => !same(h, hub));
      return [
        { i, into, hub, to: s.tokenOut, final: true },
        ...(otherHub ? [{ i, into, hub, to: otherHub, final: false }] : []),
      ];
    })
  );
  const second = await quoteLists(quote, legsFromHub.map((l) => ({ tokenIn: l.hub, amountIn: l.into[0].out, routes: poolsBetween(search, l.hub, l.to).map((h) => [h]) })));
  const candidates: Candidate[][] = reached.map((f) => [...f.direct]);
  const hubs: Found['hubs'][] = swaps.map(() => []);
  const acrossHubs: { i: number; hub: Hex; via: Candidate }[] = [];
  legsFromHub.forEach((l, k) => {
    const via = l.into[0];
    if (l.final) {
      second[k].forEach((c) => candidates[l.i].push({ hops: [...via.hops, ...c.hops], out: c.out }));
      hubs[l.i].push({ into: l.into, onward: second[k] });
    } else if (second[k][0]) acrossHubs.push({ i: l.i, hub: l.to, via: { hops: [...via.hops, ...second[k][0].hops], out: second[k][0].out } });
  });

  // Round 3: three pools, only for a pair nothing shorter connects.
  const stranded = acrossHubs.filter((a) => candidates[a.i].length === 0);
  const third = await quoteLists(quote, stranded.map((a) => ({ tokenIn: a.hub, amountIn: a.via.out, routes: poolsBetween(search, a.hub, swaps[a.i].tokenOut).map((h) => [h]) })));
  stranded.forEach((a, k) => third[k].forEach((c) => candidates[a.i].push({ hops: [...a.via.hops, ...c.hops], out: c.out })));

  return swaps.map((s, i) => {
    const best = candidates[i].reduce((top, c) => (c.out > top ? c.out : top), ZERO);
    // The order's own worth in ETH is already among the quotes, so gas needs no outside price.
    const inEth = [
      ...(same(s.tokenIn, venues.weth) ? [s.amountIn] : same(s.tokenOut, venues.weth) ? [best] : []),
      ...reached[i].toHub.flatMap((h) => (same(h.hub, venues.weth) ? [h.into[0].out] : [])),
      ...acrossHubs.flatMap((a) => (a.i === i && same(a.hub, venues.weth) ? [a.via.out] : [])),
    ].reduce((top, v) => (v > top ? v : top), ZERO);
    const gasCost = (hops: Hop[]) =>
      gasPrice === null || inEth === ZERO ? (best * UNKNOWN_GAS_BPS) / BigInt(10000) : (BigInt(legGas(hops)) * gasPrice * best) / inEth;
    const cap = (best * MAX_GAS_WEIGHT_BPS) / BigInt(10000);
    const value: Found['value'] = ({ hops, out }) => {
      const gas = gasCost(hops);
      return out - (gas > cap ? cap : gas);
    };
    const worth = new Map(candidates[i].map((c) => [c, value(c)]));
    candidates[i].sort((a, b) => descending(worth.get(a)!, worth.get(b)!) || descending(a.out, b.out) || a.hops.length - b.hops.length);
    return { candidates: candidates[i], direct: reached[i].direct, hubs: hubs[i], gasCost, value };
  });
}

/** Whether a swap uses a pool the same way an earlier swap of the basket does. */
function sharesPool(swaps: SwapRequest[], parts: RoutePart[][]): boolean {
  const all = swaps.flatMap((s, i) => pushes(s.tokenIn, parts[i]));
  return new Set(all).size < all.length;
}

const queriesOf = (swaps: SwapRequest[], parts: RoutePart[][]): RouteQuery[] =>
  swaps.flatMap((s, i) => (parts[i] ?? []).map((p) => ({ tokenIn: s.tokenIn, amountIn: p.amountIn, hops: p.hops })));

/**
 * Plans swaps that meet in a pool. Each swap that finds a pool already used is searched again on top of the swaps
 * before it. That plan and the original one are then quoted in order, as one transaction, and the better one is
 * returned with the amounts it will really pay.
 */
async function planTogether(quote: QuoteRoutes, swaps: SwapRequest[], found: Found[], alone: RoutePart[][], maxParts: number): Promise<RoutePart[][]> {
  const planned: RoutePart[][] = [];
  const used = new Set<string>();
  for (const [i, s] of swaps.entries()) {
    let parts = alone[i];
    if (pushes(s.tokenIn, parts).some((p) => used.has(p))) {
      const before = queriesOf(swaps, planned);
      const onTop: QuoteRoutes = async (queries) => (await quote([...before, ...queries], before.length)).slice(before.length);
      const [ranked] = await quoteLists(onTop, [{ tokenIn: s.tokenIn, amountIn: s.amountIn, routes: alternatives(found[i]) }]);
      ranked.sort((a, b) => descending(found[i].value(a), found[i].value(b)));
      [parts] = await splitOrders(onTop, [s], [found[i]], [disjoint(s.tokenIn, ranked, maxParts)]);
    }
    planned.push(parts);
    pushes(s.tokenIn, parts).forEach((p) => used.add(p));
  }

  const inOrder = async (parts: RoutePart[][]): Promise<RoutePart[][]> => {
    const queries = queriesOf(swaps, parts);
    const amounts = await quote(queries, queries.length);
    let at = 0;
    const real = parts.map((list) => list.map((p) => ({ ...p, amountOut: amounts[at++] })));
    return real.map((list) => (list.some((p) => p.amountOut === ZERO) ? [] : list));
  };
  const [together, original] = await Promise.all([inOrder(planned), inOrder(alone)]);

  // Amounts of different tokens are compared through what they have in common: one output token, or one input token.
  const oneOutput = swaps.every((s) => same(s.tokenOut, swaps[0].tokenOut));
  const oneInput = swaps.every((s) => same(s.tokenIn, swaps[0].tokenIn));
  const score = (parts: RoutePart[][]) =>
    parts.reduce((total, list, i) => {
      if (list.length === 0) return total;
      const net = Number(list.reduce((sum, p) => sum + found[i].value({ hops: p.hops, out: p.amountOut }), ZERO));
      return total + (oneOutput ? net : (net / Number(outOf(alone[i]))) * (oneInput ? Number(swaps[i].amountIn) : 1));
    }, 0);
  const missing = (parts: RoutePart[][]) => parts.filter((list) => list.length === 0).length;
  const better = missing(together) !== missing(original) ? missing(together) < missing(original) : score(together) >= score(original);
  return better ? together : original;
}

/** Routes worth another look once the first choice has been used: other pools of the pair, and other ways in and out of each hub. */
function alternatives(f: Found): Hop[][] {
  const throughHubs = f.hubs.flatMap((h) => h.into.slice(0, 3).flatMap((a) => h.onward.slice(0, 2).map((b) => [...a.hops, ...b.hops])));
  const short = [...f.direct.slice(0, 3).map((c) => c.hops), ...throughHubs];
  return short.length > 0 ? short : f.candidates.slice(0, 3).map((c) => c.hops);
}

/** Half the round trip, geometrically: 1 − √(returned / spent). */
export function oneWayCostBps(spent: bigint, returned: bigint): number {
  if (returned <= ZERO) return 10000;
  if (returned >= spent) return 0;
  const ratio = Number((returned * BigInt(1_000_000_000)) / spent) / 1_000_000_000;
  return Math.round(10000 * (1 - Math.sqrt(ratio)));
}

/** The best routes that share no pool, so the quote of each stays true while the others run. */
function disjoint(tokenIn: Hex, ranked: Candidate[], max: number): Candidate[] {
  const used = new Set<string>();
  const picked: Candidate[] = [];
  for (const c of ranked) {
    if (picked.length === max) break;
    const pools = poolsOf(tokenIn, c.hops);
    if (pools.some((p) => used.has(p))) continue;
    pools.forEach((p) => used.add(p));
    picked.push(c);
  }
  return picked;
}

async function splitOrders(quote: QuoteRoutes, swaps: SwapRequest[], found: Pick<Found, 'gasCost'>[], routes: Candidate[][]): Promise<RoutePart[][]> {
  const portion = (amount: bigint, k: number) => (amount * BigInt(k)) / BigInt(SPLIT_STEPS);
  const splittable = (i: number) => routes[i].length > 1 && portion(swaps[i].amountIn, 1) > ZERO;

  const queries: RouteQuery[] = swaps.flatMap((s, i) =>
    splittable(i) ? routes[i].flatMap((r) => Array.from({ length: SPLIT_STEPS - 1 }, (_, k) => ({ tokenIn: s.tokenIn, amountIn: portion(s.amountIn, k + 1), hops: r.hops }))) : []
  );
  const amounts = queries.length > 0 ? await quote(queries) : [];
  let at = 0;
  return swaps.map((s, i) => {
    const best = routes[i][0];
    if (!best) return [];
    const whole = [{ hops: best.hops, amountIn: s.amountIn, amountOut: best.out }];
    if (!splittable(i)) return whole;
    // outs[r][k]: what route r pays for k steps of the order.
    const outs = routes[i].map((r) => [ZERO, ...Array.from({ length: SPLIT_STEPS - 1 }, () => amounts[at++]), r.out]);
    const steps = bestSplit(outs, routes[i].map((r) => found[i].gasCost(r.hops)));
    const chosen = steps.map((k, r) => ({ r, k })).filter((x) => x.k > 0);
    if (chosen.length === 1) return whole;
    // The rounding remainder goes with the first part. It is a few units: far below any quote's own precision.
    const rest = s.amountIn - chosen.slice(1).reduce((sum, x) => sum + portion(s.amountIn, x.k), ZERO);
    return chosen.map((x, n) => ({ hops: routes[i][x.r].hops, amountIn: n === 0 ? rest : portion(s.amountIn, x.k), amountOut: outs[x.r][x.k] }));
  });
}

/**
 * Steps per route that pay the most in total after each used route's cost (dynamic programme over routes × steps).
 * A route quoting 0 for k > 0 steps is not used there.
 */
export function bestSplit(outs: bigint[][], costs: bigint[] = outs.map(() => ZERO)): number[] {
  const total = outs[0].length - 1;
  let best: ({ out: bigint; steps: number[] } | null)[] = Array.from({ length: total + 1 }, (_, k) => (k === 0 ? { out: ZERO, steps: [] } : null));
  for (const [r, route] of outs.entries()) {
    best = best.map((_, k) => {
      let top: { out: bigint; steps: number[] } | null = null;
      for (let take = 0; take <= k; take++) {
        const prev = best[k - take];
        if (!prev || (take > 0 && route[take] === ZERO)) continue;
        const out = prev.out + (take > 0 ? route[take] - costs[r] : ZERO);
        if (!top || out > top.out) top = { out, steps: [...prev.steps, take] };
      }
      return top;
    });
  }
  return best[total]?.steps ?? outs.map((_, r) => (r === 0 ? total : 0));
}
