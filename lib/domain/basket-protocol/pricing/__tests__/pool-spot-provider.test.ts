import { describe, expect, it } from 'vitest';
import { getAddress, zeroAddress, type Hex } from 'viem';
import type { AssetIdentity } from '@/types/basket-protocol';
import { PoolSpotPriceProvider } from '../pool-spot-provider';
import { PriceDataGapError, PriceUnavailableError } from '../provider';

const STABLE = getAddress('0x00000000000000000000000000000000000000f1');
const WETH = getAddress('0x00000000000000000000000000000000000000a1');
const STOCK = getAddress('0x00000000000000000000000000000000000000b1');
const Q96 = BigInt(2) ** BigInt(96);

interface Pool { a: Hex; b: Hex; fee: number; sqrt: bigint; held: Record<string, bigint>; liquidity?: bigint }
/** sqrtPriceX96 of a pool where one raw unit of token0 buys num/den raw units of token1 (both perfect squares). */
const sqrt = (num: bigint, den: bigint) => (Q96 * num) / den;
const e = (n: number) => BigInt(10) ** BigInt(n);

// WETH (18) at 2500 dollars (6): raw price 2500e6/1e18 = 50²/(1e6)².
const wethDollar = (held = BigInt(100) * e(6)): Pool => ({ a: WETH, b: STABLE, fee: 3000, sqrt: sqrt(BigInt(50), e(6)), held: { [STABLE]: held } });
// STOCK (18) at 0.04 WETH: token0 is WETH, which buys 25 STOCK.
const stockWeth = (held = e(17)): Pool => ({ a: WETH, b: STOCK, fee: 3000, sqrt: sqrt(BigInt(5), BigInt(1)), held: { [WETH]: held } });
// STOCK at 400 dollars: 400e6/1e18 = 20²/(1e6)².
const stockDollar = (held: bigint, fee = 500, liquidity?: bigint): Pool => ({ a: STOCK, b: STABLE, fee, sqrt: sqrt(BigInt(20), e(6)), held: { [STABLE]: held }, liquidity });

function provider(pools: Pool[], o: { fails?: boolean; chainId?: number; ethUsd?: () => Promise<{ price: string; source: string }> } = {}) {
  const at = (i: number) => getAddress(`0x${(0xb00 + i).toString(16).padStart(40, '0')}`);
  const readContract = async ({ address, functionName, args }: { address: Hex; functionName: string; args?: unknown[] }) => {
    if (o.fails) throw new Error('node down');
    if (functionName === 'decimals') return address === STABLE ? 6 : 18;
    if (functionName === 'getPool') {
      const i = pools.findIndex((p) => p.fee === args![2] && [p.a, p.b].includes(args![0] as Hex) && [p.a, p.b].includes(args![1] as Hex));
      return i < 0 ? zeroAddress : at(i);
    }
    if (functionName === 'balanceOf') return pools.find((_, i) => at(i) === args![0])!.held[address] ?? BigInt(0);
    const pool = pools.find((_, i) => at(i) === address)!;
    if (functionName === 'liquidity') return pool.liquidity ?? BigInt(1);
    return [pool.sqrt, 0, 0, 0, 0, 0, true];
  };
  return new PoolSpotPriceProvider({ chain: 'base', chainId: o.chainId ?? 84532, client: { readContract } as never, factory: STABLE, weth: WETH, stable: { address: STABLE, symbol: 'USDC', decimals: 6 }, now: () => 1_800_000_000_000, ethUsd: o.ethUsd });
}
const at = (address: string) => ({ chain: 'base', address }) as AssetIdentity;
const price = async (p: PoolSpotPriceProvider, address: string) => Number((await p.getPrice(at(address))).price);

describe('PoolSpotPriceProvider', () => {
  it('refuses any chain that is not a test network', () => {
    for (const chainId of [1, 10, 137]) expect(() => provider([], { chainId })).toThrow(/test networks only/);
  });

  it('prices ETH, WETH and the stablecoin however small the pool', async () => {
    const p = provider([wethDollar(BigInt(1))]);
    expect(await price(p, WETH)).toBeCloseTo(2500, 6);
    expect(await price(p, zeroAddress)).toBeCloseTo(2500, 6);
    expect(await price(p, STABLE)).toBe(1);
  });

  it('prices a token that only trades against WETH, through the WETH price', async () => {
    const p = provider([wethDollar(), stockWeth()]);
    expect(await price(p, STOCK)).toBeCloseTo(100, 6);
    expect((await p.getPrice(at(STOCK))).source).toMatch(/:WETH\|uniswap-v3-spot:.*:USDC$/);
  });

  it('prefers a usable dollar pool, else the pool that holds the most dollars, and skips an empty one', async () => {
    // 0.1 WETH is 250 dollars, and the price through it still loses to a direct pool with a few dollars in it.
    expect(await price(provider([wethDollar(), stockWeth(), stockDollar(BigInt(4) * e(6))]), STOCK)).toBeCloseTo(100, 6);
    expect(await price(provider([wethDollar(), stockWeth(), stockDollar(BigInt(5) * e(6))]), STOCK)).toBeCloseTo(400, 6);
    expect(await price(provider([wethDollar(), stockWeth(), stockDollar(e(12), 500, BigInt(0))]), STOCK)).toBeCloseTo(100, 6);
  });

  it('takes the ETH price from the feed over the pool, and from the pool when the feed does not answer', async () => {
    const ethUsd = async () => ({ price: '1500', source: 'chainlink:0xfeed' });
    expect(await price(provider([wethDollar(), stockWeth()], { ethUsd }), WETH)).toBe(1500);
    expect(await price(provider([stockWeth()], { ethUsd }), STOCK)).toBeCloseTo(60, 6);
    expect(await price(provider([wethDollar()], { ethUsd: async () => Promise.reject(new Error('down')) }), WETH)).toBeCloseTo(2500, 6);
  });

  it('calls a missing pool a gap and an unreadable node an outage', async () => {
    await expect(provider([wethDollar()]).getPrice(at(STOCK))).rejects.toBeInstanceOf(PriceDataGapError);
    await expect(provider([stockWeth()]).getPrice(at(STOCK))).rejects.toBeInstanceOf(PriceDataGapError);
    const err = await provider([], { fails: true }).getPrice(at(WETH)).catch((x) => x);
    expect(err).toBeInstanceOf(PriceUnavailableError);
    expect(err).not.toBeInstanceOf(PriceDataGapError);
  });
});
