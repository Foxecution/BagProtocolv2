import { zeroAddress, type Hex } from 'viem';
import type { Hop } from './abi';
import { ALLOWED_V4_HOOKS, V4_STANDARD_POOLS, V4_VENUE, type ComposerVenues, type OwnComposerChain } from './config';
import type { QuoteRoutes, RouteQuery } from './quoter';

// -----------------------------------------------------------------------------
// Best-route search, same chain. For each swap:
//   1. every known pool of the pair, and every route through WETH and/or the
//      chain's stablecoin, is quoted live on chain at the real size;
//   2. the best few routes that share no pool are quoted at 20/40/60/80% of the
//      size, and the order is split where that pays more than one route alone;
//   3. swaps that go through the same pool are priced one after the other, as the
//      transaction runs them, and one that loses by it looks for another route;
//   4. the result is sold back on paper: what is lost on the way there and back
//      is the cost of the trade, measured without any outside price.
// All swaps of a basket are searched together, so a basket costs the same few
// round trips to the node as a single swap.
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
}

const SPLIT_STEPS = 5;
const MAX_PARTS = 3;
/** An extra route costs gas; it has to beat the single best route by this much. */
const MIN_SPLIT_GAIN_BPS = BigInt(5);
/** A swap that gets this much less because of the ones before it looks for another route. */
const MIN_REROUTE_LOSS_BPS = BigInt(10);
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
      .sort((a, b) => (a.out === b.out ? 0 : a.out > b.out ? -1 : 1))
  );
}

/** What earlier swaps of the same transaction put into each pool, per direction. */
type Usage = Map<string, bigint>;
const usageKey = (tokenIn: string, h: Hop) => `${poolKey(tokenIn, h)}>${h.tokenOut.toLowerCase()}`;

/**
 * Quotes against pools the transaction has already traded through. Selling a then b into one of these pools pays the
 * same as selling a + b at once, so the second one gets quote(a + b) - quote(a). An earlier swap in the opposite
 * direction only improves the price and is left out.
 */
function quoteAfter(quote: QuoteRoutes, used: Usage): QuoteRoutes {
  return async (queries) => {
    const amounts = queries.map((q) => q.amountIn);
    const token = queries.map((q) => q.tokenIn);
    const longest = Math.max(0, ...queries.map((q) => q.hops.length));
    for (let h = 0; h < longest; h++) {
      const live = queries.flatMap((q, i) => (q.hops[h] && amounts[i] > ZERO ? [{ i, hop: q.hops[h], before: used.get(usageKey(token[i], q.hops[h])) ?? ZERO }] : []));
      const asks = live.flatMap(({ i, hop, before }) => [
        { tokenIn: token[i], amountIn: before + amounts[i], hops: [hop] },
        ...(before > ZERO ? [{ tokenIn: token[i], amountIn: before, hops: [hop] }] : []),
      ]);
      const outs = asks.length > 0 ? await quote(asks) : [];
      let at = 0;
      for (const { i, hop, before } of live) {
        const all = outs[at++];
        const earlier = before > ZERO ? outs[at++] : ZERO;
        amounts[i] = all > earlier ? all - earlier : ZERO;
        token[i] = hop.tokenOut;
      }
    }
    return amounts;
  };
}

/** Prices the parts in the order the transaction runs them, and records in `used` what they put into each pool. */
async function priceInOrder(quote: QuoteRoutes, tokenIn: Hex, parts: RoutePart[], used: Usage): Promise<RoutePart[]> {
  // Parts of one swap share no pool, so they are priced together.
  const amounts = parts.map((p) => p.amountIn);
  const token = parts.map(() => tokenIn);
  for (let h = 0; h < Math.max(0, ...parts.map((p) => p.hops.length)); h++) {
    const live = parts.flatMap((p, i) => (p.hops[h] && amounts[i] > ZERO ? [i] : []));
    const outs = await quoteAfter(quote, used)(live.map((i) => ({ tokenIn: token[i], amountIn: amounts[i], hops: [parts[i].hops[h]] })));
    live.forEach((i, k) => {
      const key = usageKey(token[i], parts[i].hops[h]);
      used.set(key, (used.get(key) ?? ZERO) + amounts[i]);
      amounts[i] = outs[k];
      token[i] = parts[i].hops[h].tokenOut;
    });
  }
  return parts.map((p, i) => ({ ...p, amountOut: amounts[i] }));
}

const totalOut = (parts: RoutePart[]) => parts.reduce((sum, p) => sum + p.amountOut, ZERO);

/** Swaps that share a pool, priced as they will run. Baskets whose swaps share none cost no extra round trip. */
async function settleSharedPools(search: RouteSearch, swaps: SwapRequest[], planned: RoutePart[][]): Promise<RoutePart[][]> {
  const keysOf = (i: number) =>
    planned[i].flatMap((p) => {
      let token: string = swaps[i].tokenIn;
      return p.hops.map((h) => {
        const key = usageKey(token, h);
        token = h.tokenOut;
        return key;
      });
    });
  const uses = new Map<string, number>();
  swaps.forEach((_, i) => new Set(keysOf(i)).forEach((k) => uses.set(k, (uses.get(k) ?? 0) + 1)));
  if (![...uses.values()].some((n) => n > 1)) return planned;

  const used: Usage = new Map();
  const settled: RoutePart[][] = [];
  for (let i = 0; i < swaps.length; i++) {
    if (planned[i].length === 0) {
      settled.push([]);
      continue;
    }
    const trial: Usage = new Map(used);
    let parts = await priceInOrder(search.quote, swaps[i].tokenIn, planned[i], trial);
    let after = trial;
    if (totalOut(parts) * BigInt(10000) < totalOut(planned[i]) * (BigInt(10000) - MIN_REROUTE_LOSS_BPS)) {
      const [other] = await searchParts({ ...search, quote: quoteAfter(search.quote, used) }, [swaps[i]]);
      if (other.length > 0) {
        const otherUsed: Usage = new Map(used);
        const repriced = await priceInOrder(search.quote, swaps[i].tokenIn, other, otherUsed);
        if (repriced.every((p) => p.amountOut > ZERO) && totalOut(repriced) > totalOut(parts)) [parts, after] = [repriced, otherUsed];
      }
    }
    // A pool emptied by the swaps before it leaves this one without a route.
    settled.push(parts.every((p) => p.amountOut > ZERO) ? parts : []);
    if (settled[i].length > 0) after.forEach((v, k) => used.set(k, v));
  }
  return settled;
}

/** A plan per swap, in order; null where no pool can take the trade. Throws only when the node cannot be read. */
export async function findRoutes(search: RouteSearch, swaps: SwapRequest[]): Promise<(RoutePlan | null)[]> {
  const parts = await settleSharedPools(search, swaps, await searchParts(search, swaps));
  // The way back.
  const back = await search.quote(
    swaps.flatMap((s, i) => parts[i].map((p) => ({ tokenIn: s.tokenOut, amountIn: p.amountOut, hops: reverseHops(s.tokenIn, p.hops) })))
  );
  let b = 0;
  return swaps.map((s, i) => {
    if (parts[i].length === 0) return null;
    const returned = parts[i].reduce((sum) => sum + back[b++], ZERO);
    return { parts: parts[i], amountOut: totalOut(parts[i]), costBps: oneWayCostBps(s.amountIn, returned) };
  });
}

/** The best parts of each swap on its own. */
async function searchParts(search: RouteSearch, swaps: SwapRequest[]): Promise<RoutePart[][]> {
  const { venues, quote } = search;
  const hubsFor = (s: SwapRequest) => [venues.stable, venues.weth].filter((h) => !same(h, s.tokenIn) && !same(h, s.tokenOut));

  // Round 1: the pair's own pools, and the way into each hub.
  const first = await quoteLists(
    quote,
    swaps.flatMap((s) => [s.tokenOut, ...hubsFor(s)].map((to) => ({ tokenIn: s.tokenIn, amountIn: s.amountIn, routes: poolsBetween(search, s.tokenIn, to).map((h) => [h]) })))
  );
  let at = 0;
  const found: { direct: Candidate[]; toHub: { hub: Hex; best: Candidate }[] }[] = swaps.map((s) => {
    const direct = first[at++];
    const toHub = hubsFor(s).flatMap((hub) => {
      const best = first[at++][0];
      return best ? [{ hub, best }] : [];
    });
    return { direct, toHub };
  });

  // Round 2: from each hub on to the target, and from one hub to the other.
  const legsFromHub = swaps.flatMap((s, i) =>
    found[i].toHub.flatMap(({ hub, best }) => {
      const otherHub = hubsFor(s).find((h) => !same(h, hub));
      return [
        { i, via: best, hub, to: s.tokenOut, final: true },
        ...(otherHub ? [{ i, via: best, hub, to: otherHub, final: false }] : []),
      ];
    })
  );
  const second = await quoteLists(quote, legsFromHub.map((l) => ({ tokenIn: l.hub, amountIn: l.via.out, routes: poolsBetween(search, l.hub, l.to).map((h) => [h]) })));
  const candidates: Candidate[][] = found.map((f) => [...f.direct]);
  const acrossHubs: { i: number; hub: Hex; via: Candidate }[] = [];
  legsFromHub.forEach((l, k) => {
    if (l.final) second[k].forEach((c) => candidates[l.i].push({ hops: [...l.via.hops, ...c.hops], out: c.out }));
    else if (second[k][0]) acrossHubs.push({ i: l.i, hub: l.to, via: { hops: [...l.via.hops, ...second[k][0].hops], out: second[k][0].out } });
  });

  // Round 3: three pools, only for a pair nothing shorter connects.
  const stranded = acrossHubs.filter((a) => candidates[a.i].length === 0);
  const third = await quoteLists(quote, stranded.map((a) => ({ tokenIn: a.hub, amountIn: a.via.out, routes: poolsBetween(search, a.hub, swaps[a.i].tokenOut).map((h) => [h]) })));
  stranded.forEach((a, k) => third[k].forEach((c) => candidates[a.i].push({ hops: [...a.via.hops, ...c.hops], out: c.out })));

  for (const c of candidates) c.sort((a, b) => (a.out === b.out ? a.hops.length - b.hops.length : a.out > b.out ? -1 : 1));
  return splitOrders(quote, swaps, candidates, Math.min(search.maxParts ?? MAX_PARTS, MAX_PARTS));
}

/** Half the round trip, geometrically: 1 − √(returned / spent). */
export function oneWayCostBps(spent: bigint, returned: bigint): number {
  if (returned <= ZERO) return 10000;
  if (returned >= spent) return 0;
  const ratio = Number((returned * BigInt(1_000_000_000)) / spent) / 1_000_000_000;
  return Math.round(10000 * (1 - Math.sqrt(ratio)));
}

async function splitOrders(quote: QuoteRoutes, swaps: SwapRequest[], candidates: Candidate[][], maxParts: number): Promise<RoutePart[][]> {
  // Best first, no pool shared, so each route's quote stays true while the others execute.
  const routes = swaps.map((s, i) => {
    const used = new Set<string>();
    const picked: Candidate[] = [];
    for (const c of candidates[i]) {
      if (picked.length === maxParts) break;
      const pools = poolsOf(s.tokenIn, c.hops);
      if (pools.some((p) => used.has(p))) continue;
      pools.forEach((p) => used.add(p));
      picked.push(c);
    }
    return picked;
  });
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
    const steps = bestSplit(outs);
    const total = steps.reduce((sum, k, r) => sum + outs[r][k], ZERO);
    if ((total - best.out) * BigInt(10000) < best.out * MIN_SPLIT_GAIN_BPS) return whole;
    const chosen = steps.map((k, r) => ({ r, k })).filter((x) => x.k > 0);
    // The rounding remainder goes with the first part. It is a few units: far below any quote's own precision.
    const rest = s.amountIn - chosen.slice(1).reduce((sum, x) => sum + portion(s.amountIn, x.k), ZERO);
    return chosen.map((x, n) => ({ hops: routes[i][x.r].hops, amountIn: n === 0 ? rest : portion(s.amountIn, x.k), amountOut: outs[x.r][x.k] }));
  });
}

/** Steps per route that pay the most in total (dynamic programme over routes × steps). A route quoting 0 for k > 0 steps is not used there. */
export function bestSplit(outs: bigint[][]): number[] {
  const total = outs[0].length - 1;
  let best: ({ out: bigint; steps: number[] } | null)[] = Array.from({ length: total + 1 }, (_, k) => (k === 0 ? { out: ZERO, steps: [] } : null));
  for (const route of outs) {
    best = best.map((_, k) => {
      let top: { out: bigint; steps: number[] } | null = null;
      for (let take = 0; take <= k; take++) {
        const prev = best[k - take];
        if (!prev || (take > 0 && route[take] === ZERO)) continue;
        const out = prev.out + route[take];
        if (!top || out > top.out) top = { out, steps: [...prev.steps, take] };
      }
      return top;
    });
  }
  return best[total]?.steps ?? outs.map((_, r) => (r === 0 ? total : 0));
}
