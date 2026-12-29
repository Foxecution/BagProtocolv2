import { describe, expect, it } from 'vitest';
import { getAddress, zeroAddress, type Hex } from 'viem';
import { COMPOSER_VENUES, V4_VENUE } from '../config';
import type { QuoteRoutes, RouteQuery } from '../quoter';
import { bestSplit, findRoutes, oneWayCostBps, poolKey, poolsBetween, reverseHops, type RoutePlan, type RouteSearch, type SwapRequest } from '../router';

const venues = COMPOSER_VENUES.robinhood;
const token = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`) as Hex;
const [A, B] = [token(0xa1), token(0xb2)];
const E = BigInt('1000000000000000000');

/** Constant-product pools with a 0.3% fee, keyed by the hop that names them. Everything is worth the same. */
function market(pools: { a: Hex; b: Hex; venue: number; fee: number; depth: bigint; tickSpacing?: number; hooks?: Hex }[]) {
  const depth = new Map<string, bigint>();
  for (const p of pools) depth.set(poolKey(p.a, { venue: p.venue, fee: p.fee, tickSpacing: p.tickSpacing ?? 0, hooks: p.hooks ?? zeroAddress, nativeEth: false, tokenOut: p.b }), p.depth);
  const calls: RouteQuery[][] = [];
  // Like the quoter contract: the first `inOrder` queries leave their mark, and each later one runs on top of them alone.
  const quote: QuoteRoutes = async (queries, inOrder = 0) => {
    calls.push(queries);
    const moved = new Map<string, { sent: bigint; out: bigint }>();
    return queries.map((q, i) => {
      let [amount, at] = [q.amountIn, q.tokenIn];
      for (const h of q.hops) {
        const d = depth.get(poolKey(at, h));
        if (!d) return BigInt(0);
        const side = `${poolKey(at, h)}>${h.tokenOut}`;
        const before = moved.get(side) ?? { sent: BigInt(0), out: BigInt(0) };
        const sent = before.sent + amount;
        const net = (sent * BigInt(997)) / BigInt(1000);
        const out = (d * net) / (d + net);
        if (i < inOrder) moved.set(side, { sent, out });
        amount = out - before.out;
        at = h.tokenOut;
      }
      return amount;
    });
  };
  const search: RouteSearch = { chain: 'robinhood', venues, quote };
  return { search, calls };
}

describe('findRoutes', () => {
  it('takes the deepest pool for a small order and does not split it', async () => {
    const { search } = market([{ a: A, b: B, venue: 0, fee: 3000, depth: BigInt(10_000) * E }, { a: A, b: B, venue: 0, fee: 500, depth: BigInt(100) * E }]);
    const [plan] = await findRoutes(search, [{ tokenIn: A, tokenOut: B, amountIn: E }]);
    expect(plan!.parts).toHaveLength(1);
    expect(plan!.parts[0].hops[0].fee).toBe(3000);
    expect(plan!.costBps).toBe(31);
  });

  it('a pool that cannot buy back is costed over the other route, and one with no way back at all still counts as a total loss', async () => {
    const deepest = { a: A, b: B, venue: 0, fee: 3000, depth: BigInt(10_000) * E };
    const oneSided = (search: RouteSearch): RouteSearch => ({
      ...search,
      quote: async (queries, inOrder) => (await search.quote(queries, inOrder)).map((out, i) => (queries[i].tokenIn === B && queries[i].hops[0].fee === 3000 ? BigInt(0) : out)),
    });
    const swap = [{ tokenIn: A, tokenOut: B, amountIn: E }];
    const [plan] = await findRoutes(oneSided(market([deepest, { a: A, b: B, venue: 0, fee: 500, depth: BigInt(1000) * E }]).search), swap);
    expect(plan!.parts[0].hops[0].fee).toBe(3000);
    expect(plan!.costBps).toBeLessThan(100);
    const [trapped] = await findRoutes(oneSided(market([deepest]).search), swap);
    expect(trapped!.costBps).toBe(10000);
  });

  it('splits a large order over two equal pools, spends every unit and beats one pool', async () => {
    const pools = [{ a: A, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E }, { a: A, b: B, venue: V4_VENUE, fee: 3000, tickSpacing: 60, depth: BigInt(1000) * E }];
    const { search } = market(pools);
    const amountIn = BigInt(300) * E + BigInt(7);
    const [split] = await findRoutes(search, [{ tokenIn: A, tokenOut: B, amountIn }]);
    const [single] = await findRoutes({ ...search, maxParts: 1 }, [{ tokenIn: A, tokenOut: B, amountIn }]);
    expect(split!.parts).toHaveLength(2);
    expect(split!.parts.reduce((s, p) => s + p.amountIn, BigInt(0))).toBe(amountIn);
    expect(split!.amountOut).toBeGreaterThan(single!.amountOut);
    expect(split!.costBps).toBeLessThan(single!.costBps);
  });

  it('never puts one pool in two parts of an order', async () => {
    const { search } = market([
      { a: A, b: venues.stable, venue: 0, fee: 500, depth: BigInt(1000) * E },
      { a: venues.stable, b: B, venue: 0, fee: 500, depth: BigInt(1000) * E },
      { a: venues.stable, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E },
    ]);
    const [plan] = await findRoutes(search, [{ tokenIn: A, tokenOut: B, amountIn: BigInt(200) * E }]);
    expect(plan!.parts).toHaveLength(1);
  });

  it('prices swaps of one basket that share a pool one after the other, and other swaps alone', async () => {
    const C = token(0xc3);
    const pools = [
      { a: venues.stable, b: venues.weth, venue: 0, fee: 500, depth: BigInt(100) * E },
      { a: venues.weth, b: A, venue: 0, fee: 3000, depth: BigInt(1000) * E },
      { a: venues.weth, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E },
      { a: venues.stable, b: C, venue: 0, fee: 3000, depth: BigInt(1000) * E },
    ];
    const amountIn = BigInt(20) * E;
    const swaps = [A, B, C].map((tokenOut) => ({ tokenIn: venues.stable, tokenOut, amountIn }));
    const { search, calls } = market(pools);
    const together = await findRoutes(search, swaps);
    const alone = await findRoutes({ ...search, independent: true }, swaps);
    expect(together[0]!.amountOut).toBe(alone[0]!.amountOut);
    expect(together[2]!.amountOut).toBe(alone[2]!.amountOut);

    // What the second swap really gets: WETH from a pool that has already sold to the first, then its own pool.
    const pay = (depth: bigint, x: bigint) => { const net = (x * BigInt(997)) / BigInt(1000); return (depth * net) / (depth + net); };
    const weth = pay(BigInt(100) * E, amountIn * BigInt(2)) - pay(BigInt(100) * E, amountIn);
    expect(together[1]!.amountOut).toBe(pay(BigInt(1000) * E, weth));
    expect(together[1]!.amountOut).toBeLessThan((alone[1]!.amountOut * BigInt(80)) / BigInt(100));

    // Nothing shared: no extra call to the node.
    calls.length = 0;
    await findRoutes(search, [swaps[0], swaps[2]]);
    const used = calls.length;
    calls.length = 0;
    await findRoutes({ ...search, independent: true }, [swaps[0], swaps[2]]);
    expect(used).toBe(calls.length);
  });

  it('goes through both hubs only when nothing shorter exists', async () => {
    const chain = [
      { a: A, b: venues.weth, venue: 0, fee: 500, depth: BigInt(1000) * E },
      { a: venues.weth, b: venues.stable, venue: 0, fee: 500, depth: BigInt(1000) * E },
      { a: venues.stable, b: B, venue: 0, fee: 500, depth: BigInt(1000) * E },
    ];
    const [long] = await findRoutes(market(chain).search, [{ tokenIn: A, tokenOut: B, amountIn: E }]);
    expect(long!.parts[0].hops.map((h) => h.tokenOut)).toEqual([venues.weth, venues.stable, B]);
    const [short] = await findRoutes(market([...chain, { a: A, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E }]).search, [{ tokenIn: A, tokenOut: B, amountIn: E }]);
    expect(short!.parts[0].hops).toHaveLength(1);
  });

  it('answers null for a pair without a pool and still routes the others, in the same number of node calls', async () => {
    const { search, calls } = market([{ a: A, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E }]);
    const plans = await findRoutes(search, [{ tokenIn: A, tokenOut: token(0xdead), amountIn: E }, { tokenIn: A, tokenOut: B, amountIn: E }]);
    expect(plans[0]).toBeNull();
    expect(plans[1]!.parts).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(5);
  });
});

describe('a basket that meets in a pool', () => {
  const C = token(0xc3);
  const deep = BigInt(100_000) * E;
  /** What the chain pays: every part run in order. */
  const execute = async (quote: QuoteRoutes, swaps: SwapRequest[], plans: (RoutePlan | null)[]) => {
    const queries = swaps.flatMap((s, i) => plans[i]!.parts.map((p) => ({ tokenIn: s.tokenIn, amountIn: p.amountIn, hops: p.hops })));
    return quote(queries, queries.length);
  };
  const amounts = (plans: (RoutePlan | null)[]) => plans.flatMap((p) => p!.parts.map((x) => x.amountOut));

  it('promises what the later leg gets after the earlier one', async () => {
    const { search } = market([
      { a: A, b: venues.weth, venue: 0, fee: 500, depth: BigInt(1000) * E },
      { a: venues.weth, b: B, venue: 0, fee: 3000, depth: deep },
      { a: venues.weth, b: C, venue: 0, fee: 3000, depth: deep },
    ]);
    const swaps = [B, C].map((tokenOut) => ({ tokenIn: A, tokenOut, amountIn: BigInt(200) * E }));
    const plans = await findRoutes(search, swaps);
    const [alone] = await findRoutes(search, [swaps[1]]);
    expect(plans[1]!.amountOut).toBeLessThan((alone!.amountOut * BigInt(99)) / BigInt(100)); // would have reverted at 1%
    expect(amounts(plans)).toEqual(await execute(search.quote, swaps, plans));
    expect(plans[1]!.costBps).toBeGreaterThan(alone!.costBps);
  });

  it('sends the later leg through another pool when the first one is used up', async () => {
    const { search } = market([
      { a: A, b: venues.weth, venue: 0, fee: 500, depth: BigInt(1100) * E },
      { a: A, b: venues.weth, venue: 0, fee: 3000, depth: BigInt(1000) * E },
      { a: venues.weth, b: B, venue: 0, fee: 3000, depth: deep },
      { a: venues.weth, b: C, venue: 0, fee: 3000, depth: deep },
    ]);
    const swaps = [B, C].map((tokenOut) => ({ tokenIn: A, tokenOut, amountIn: BigInt(200) * E }));
    const plans = await findRoutes({ ...search, maxParts: 1 }, swaps);
    expect(plans.map((p) => p!.parts[0].hops[0].fee)).toEqual([500, 3000]);
    expect(amounts(plans)).toEqual(await execute(search.quote, swaps, plans));
  });

  it('asks the node nothing extra when the legs share no pool', async () => {
    const { search, calls } = market([{ a: A, b: B, venue: 0, fee: 3000, depth: deep }, { a: A, b: C, venue: 0, fee: 3000, depth: deep }]);
    await findRoutes(search, [{ tokenIn: A, tokenOut: B, amountIn: E }]);
    const one = calls.length;
    await findRoutes(search, [B, C].map((tokenOut) => ({ tokenIn: A, tokenOut, amountIn: E })));
    expect(calls.length - one).toBe(one);
  });
});

describe('splitting against the gas it costs', () => {
  // 2 WETH over two equal pools of 1000: the second route earns about 0.002 WETH.
  const { search } = market([500, 3000].map((fee) => ({ a: venues.weth, b: B, venue: 0, fee, depth: BigInt(1000) * E })));
  const parts = async (gasPrice?: RouteSearch['gasPrice']) =>
    (await findRoutes({ ...search, gasPrice }, [{ tokenIn: venues.weth, tokenOut: B, amountIn: BigInt(2) * E }]))[0]!.parts.length;

  it('splits when the extra route earns more than its gas, and not when it does not', async () => {
    expect(await parts(async () => BigInt(1e9))).toBe(2); // 105,000 gas at 1 gwei: 0.0001
    expect(await parts(async () => BigInt(100e9))).toBe(1); // at 100 gwei: 0.01
  });

  it('never takes an almost empty pool because it is a little cheaper to call', async () => {
    const { search } = market([
      { a: venues.weth, b: B, venue: 0, fee: 3000, depth: BigInt(1000) * E },
      { a: venues.weth, b: B, venue: V4_VENUE, fee: 3000, tickSpacing: 60, depth: BigInt(1000) },
    ]);
    const amountIn = BigInt(3e12); // worth far less than its own gas
    const [plan] = await findRoutes({ ...search, gasPrice: async () => BigInt(100e9) }, [{ tokenIn: venues.weth, tokenOut: B, amountIn }]);
    expect(plan!.parts.map((p) => p.hops[0].venue)).toEqual([0]);
  });

  it('still trades when the node does not tell the gas price', async () => {
    expect(await parts(async () => { throw new Error('no gas price'); })).toBe(await parts());
  });
});

describe('pools', () => {
  it('asks for native-ETH and WETH variants of v4 pools only when ETH is in the pair', () => {
    expect(poolsBetween({ chain: 'robinhood', venues }, A, B).some((h) => h.nativeEth)).toBe(false);
    expect(poolsBetween({ chain: 'robinhood', venues }, A, venues.weth).filter((h) => h.nativeEth)).toHaveLength(4);
  });

  it('adds listed pools for their own pair, and never one with an unreviewed hook', () => {
    const extra = { tokenA: B, tokenB: A, venue: V4_VENUE, fee: 1234, tickSpacing: 7 };
    const withPools = (hooks: string, tokenIn = A) => poolsBetween({ chain: 'robinhood', venues, extraPools: [{ ...extra, hooks }] }, tokenIn, B).filter((h) => h.fee === 1234);
    expect(withPools(zeroAddress)).toHaveLength(1);
    expect(withPools(zeroAddress, token(0xc3))).toHaveLength(0);
    expect(withPools(token(0xbad))).toHaveLength(0);
  });

  it('reverses a route through the same pools', () => {
    const [h1, h2] = [poolsBetween({ chain: 'robinhood', venues }, A, venues.stable)[0], poolsBetween({ chain: 'robinhood', venues }, venues.stable, B)[1]];
    const back = reverseHops(A, [h1, h2]);
    expect(back.map((h) => h.tokenOut)).toEqual([venues.stable, A]);
    expect(poolKey(B, back[0])).toBe(poolKey(venues.stable, h2));
  });
});

describe('arithmetic', () => {
  it('finds the best split, including giving everything to one route', () => {
    expect(bestSplit([[BigInt(0), BigInt(10), BigInt(18), BigInt(24), BigInt(28), BigInt(30)], [BigInt(0), BigInt(10), BigInt(18), BigInt(24), BigInt(28), BigInt(30)]]).sort()).toEqual([2, 3]);
    expect(bestSplit([[BigInt(0), BigInt(10), BigInt(20), BigInt(30), BigInt(40), BigInt(50)], [BigInt(0), BigInt(1), BigInt(2), BigInt(3), BigInt(4), BigInt(5)]])).toEqual([5, 0]);
    expect(bestSplit([[BigInt(0), BigInt(0), BigInt(0), BigInt(0), BigInt(0), BigInt(9)], [BigInt(0), BigInt(5), BigInt(6), BigInt(7), BigInt(0), BigInt(0)]])).toEqual([5, 0]);
  });

  it('uses a second route only when it earns more than it costs', () => {
    const route = [0, 10, 18, 24, 28, 30].map(BigInt);
    expect(bestSplit([route, route], [BigInt(11), BigInt(11)]).sort()).toEqual([2, 3]); // 42 - 22 against 30 - 11
    expect(bestSplit([route, route], [BigInt(13), BigInt(13)]).sort()).toEqual([0, 5]);
  });

  it('measures the one-way cost from the round trip', () => {
    expect(oneWayCostBps(BigInt(10_000), BigInt(10_000))).toBe(0);
    expect(oneWayCostBps(BigInt(10_000), BigInt(8_100))).toBe(1000);
    expect(oneWayCostBps(BigInt(10_000), BigInt(0))).toBe(10000);
  });
});
