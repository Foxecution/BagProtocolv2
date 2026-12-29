import { describe, expect, it } from 'vitest';
import { getAddress, zeroAddress, type Hex } from 'viem';
import { COMPOSER_VENUES, V4_VENUE } from '../config';
import type { QuoteRoutes, RouteQuery } from '../quoter';
import { bestSplit, findRoutes, oneWayCostBps, poolKey, poolsBetween, reverseHops, type RouteSearch } from '../router';

const venues = COMPOSER_VENUES.robinhood;
const token = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`) as Hex;
const [A, B] = [token(0xa1), token(0xb2)];
const E = BigInt('1000000000000000000');

/** Constant-product pools with a 0.3% fee, keyed by the hop that names them. Everything is worth the same. */
function market(pools: { a: Hex; b: Hex; venue: number; fee: number; depth: bigint; tickSpacing?: number; hooks?: Hex }[]) {
  const depth = new Map<string, bigint>();
  for (const p of pools) depth.set(poolKey(p.a, { venue: p.venue, fee: p.fee, tickSpacing: p.tickSpacing ?? 0, hooks: p.hooks ?? zeroAddress, nativeEth: false, tokenOut: p.b }), p.depth);
  const calls: RouteQuery[][] = [];
  const quote: QuoteRoutes = async (queries) => {
    calls.push(queries);
    return queries.map((q) => {
      let [amount, at] = [q.amountIn, q.tokenIn];
      for (const h of q.hops) {
        const d = depth.get(poolKey(at, h));
        if (!d) return BigInt(0);
        const net = (amount * BigInt(997)) / BigInt(1000);
        amount = (d * net) / (d + net);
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

  describe('swaps that meet in one pool', () => {
    const [C, U, W] = [token(0xc3), venues.stable, venues.weth];
    const sellBoth = [{ tokenIn: A, tokenOut: U, amountIn: BigInt(50) * E }, { tokenIn: C, tokenOut: U, amountIn: BigInt(50) * E }];
    const deep = [{ a: A, b: W, venue: 0, fee: 3000, depth: BigInt(1_000_000) * E }, { a: C, b: W, venue: 0, fee: 3000, depth: BigInt(1_000_000) * E }];
    const shared = { a: W, b: U, venue: 0, fee: 500, depth: BigInt(100) * E };

    it('prices the second on what the first left behind', async () => {
      const { search } = market([...deep, shared]);
      const [first, second] = await findRoutes(search, sellBoth);
      const [alone] = await findRoutes(search, [sellBoth[1]]);
      expect(first!.amountOut).toBe(alone!.amountOut);
      // 100 in all into a pool 100 deep pays about 50, and the first 50 of it took a third of the depth.
      expect(Number(second!.amountOut / BigInt(1e14)) / 1e4).toBeCloseTo(16.6, 0);
      expect(second!.costBps).toBeGreaterThan(alone!.costBps);
    });

    it('sends the second elsewhere when that pays more', async () => {
      const { search } = market([...deep, shared, { a: C, b: U, venue: 0, fee: 10000, depth: BigInt(60) * E }]);
      const [, second] = await findRoutes({ ...search, maxParts: 1 }, sellBoth);
      expect(second!.parts[0].hops).toHaveLength(1);
    });

    it('asks nothing extra when no pool is shared', async () => {
      const apart = market([{ a: A, b: U, venue: 0, fee: 500, depth: BigInt(1000) * E }, { a: C, b: U, venue: 0, fee: 500, depth: BigInt(1000) * E }]);
      await findRoutes(apart.search, sellBoth);
      const calls = apart.calls.length;
      const one = market([{ a: A, b: U, venue: 0, fee: 500, depth: BigInt(1000) * E }]);
      await findRoutes(one.search, [sellBoth[0]]);
      expect(calls).toBe(one.calls.length);
    });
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

  it('measures the one-way cost from the round trip', () => {
    expect(oneWayCostBps(BigInt(10_000), BigInt(10_000))).toBe(0);
    expect(oneWayCostBps(BigInt(10_000), BigInt(8_100))).toBe(1000);
    expect(oneWayCostBps(BigInt(10_000), BigInt(0))).toBe(10000);
  });
});
