import { describe, expect, it } from 'vitest';
import { zeroAddress, type Hex } from 'viem';
import type { RouteSearch } from '../../bag-composer/router';
import { decodeOrder, encodeOrder, planShares, type ArrivalOrder } from '../order';

const id = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const [USDC, WETH, STOCK, FACTORY, OWNER] = [1, 2, 3, 4, 5].map(id);

/** Every pool pays one for one, less 1%, except those of `dead`. */
const search = (dead?: Hex): RouteSearch => ({
  chain: 'base',
  venues: { weth: WETH, stable: USDC, poolManager: zeroAddress, factories: [{ name: 'uniswap-v3', factory: FACTORY, byTickSpacing: false, tiers: [3000] }] },
  quote: async (queries) => queries.map((q) => (q.hops.some((h) => h.venue !== 0 || h.tokenOut === dead) ? BigInt(0) : q.hops.reduce((x) => (x * BigInt(99)) / BigInt(100), q.amountIn))),
});
const basket = [{ address: WETH, weightBps: 5000 }, { address: STOCK, weightBps: 3000 }, { address: USDC, weightBps: 2000 }];

describe('arrival orders', () => {
  it('plans one route per asset and keeps the part that is already in USDC', async () => {
    const shares = await planShares(search(), USDC, BigInt(1_000_000), basket, 100);
    expect(shares.map((s) => s.bps)).toEqual([BigInt(5000), BigInt(3000), BigInt(2000)]);
    expect(shares.map((s) => s.minOut)).toEqual([BigInt(490_050), BigInt(294_030), BigInt(0)]);
    expect(shares.map((s) => s.hops.length)).toEqual([1, 1, 0]);
  });

  it('refuses a basket it cannot buy in full', async () => {
    const plan = (b: typeof basket, dead?: Hex) => planShares(search(dead), USDC, BigInt(1_000_000), b, 100);
    await expect(plan(basket, STOCK)).rejects.toThrow('No route');
    await expect(plan(basket.slice(1))).rejects.toThrow('100%');
    await expect(plan([{ address: USDC, weightBps: 10_000 }])).rejects.toThrow('needs no purchase');
    // Too small to give the order a minimum.
    await expect(planShares(search(), USDC, BigInt(2), basket, 100)).rejects.toThrow('No route');
  });

  it('survives the trip through the transfer', async () => {
    const order: ArrivalOrder = {
      owner: OWNER, tokenIn: USDC, minAmountIn: BigInt(990_000), deadline: BigInt(1_800_000_000), nonce: `0x${'07'.repeat(32)}`,
      shares: await planShares(search(), USDC, BigInt(990_000), basket, 100),
    };
    expect(decodeOrder(encodeOrder(order))).toEqual(order);
  });
});
