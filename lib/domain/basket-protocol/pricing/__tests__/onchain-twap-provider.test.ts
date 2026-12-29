import { describe, expect, it, vi } from 'vitest';
import { getAddress, zeroAddress, type Hex } from 'viem';
import type { AssetIdentity } from '@/types/basket-protocol';
import { getSqrtRatioAtTick } from '../uniswap-v3-twap';
import { OnchainFirstPriceProvider, OnchainTwapPriceProvider } from '../onchain-twap-provider';
import { PriceDataGapError, PriceUnavailableError } from '../provider';

const STABLE = getAddress('0x00000000000000000000000000000000000000f1');
const WETH = getAddress('0x00000000000000000000000000000000000000a1');
const POOL = getAddress('0x0000000000000000000000000000000000000b01');
const THIN = getAddress('0x0000000000000000000000000000000000000b02');
const NOW = 1_800_000_000_000;
/** 1 WETH (18 decimals, token0) = 2000 dollars (6 decimals). */
const TICK = Math.round(Math.log(2000 / 1e12) / Math.log(1.0001));

function provider(o: { spotTick?: number; dollars?: number; observe?: () => never; blockAgeMs?: number; getPoolFails?: boolean } = {}) {
  const calls: string[] = [];
  const readContract = async ({ address, functionName, args }: { address: Hex; functionName: string; args?: unknown[] }) => {
    calls.push(functionName);
    if (functionName === 'decimals') return 18;
    if (functionName === 'getPool') {
      if (o.getPoolFails) throw new Error('node down');
      return args![2] === 500 ? POOL : args![2] === 3000 ? THIN : zeroAddress;
    }
    // The thin pool claims far more liquidity, as anyone can arrange with a narrow range; it lacks the dollars.
    if (functionName === 'balanceOf') return BigInt(args![0] === THIN ? 50 : (o.dollars ?? 500_000)) * BigInt(1_000_000);
    if (functionName === 'liquidity') return BigInt(address === THIN ? 1_000_000 : 1000);
    if (functionName === 'observe') return o.observe ? o.observe() : [[BigInt(0), BigInt(TICK) * BigInt(1800)], []];
    if (functionName === 'slot0') return [getSqrtRatioAtTick(o.spotTick ?? TICK), 0, 0, 0, 0, 0, true];
    throw new Error(functionName);
  };
  const client = { readContract, getBlock: async () => ({ timestamp: BigInt((NOW - (o.blockAgeMs ?? 0)) / 1000) }) };
  const p = new OnchainTwapPriceProvider({ chain: 'base', client: client as never, factory: POOL, weth: WETH, stable: { address: STABLE, symbol: 'USDC', decimals: 6 }, now: () => NOW });
  return { p, calls };
}
const at = (address: string, chain = 'base') => ({ chain, address }) as AssetIdentity;

describe('OnchainTwapPriceProvider', () => {
  it('prices ETH and WETH alike from the deep pool, and the stablecoin at one', async () => {
    const { p, calls } = provider();
    const eth = await p.getPrice(at(zeroAddress));
    expect(Number(eth.price)).toBeGreaterThan(1999);
    expect(Number(eth.price)).toBeLessThan(2001);
    expect(eth.source).toContain(POOL.toLowerCase());
    const before = calls.length;
    expect((await p.getPrice(at(WETH))).price).toBe(eth.price);
    expect(calls.length).toBe(before);
    expect((await p.getPrice(at(STABLE))).price).toBe('1');
  });

  it('gives no price when the pool has just moved away from its average', async () => {
    await expect(provider({ spotTick: TICK + 400 }).p.getPrice(at(WETH))).rejects.toMatchObject({ cause: 'SOURCES_DISAGREE' });
    await expect(provider({ spotTick: TICK - 200 }).p.getPrice(at(WETH))).resolves.toBeTruthy();
  });

  it('calls a shallow pool or a short history a gap, and a dead or stale node an outage', async () => {
    await expect(provider({ dollars: 99_999 }).p.getPrice(at(WETH))).rejects.toBeInstanceOf(PriceDataGapError);
    await expect(provider({ observe: () => { throw new Error('execution reverted: OLD'); } }).p.getPrice(at(WETH))).rejects.toBeInstanceOf(PriceDataGapError);
    for (const o of [{ getPoolFails: true }, { blockAgeMs: 600_000 }, { observe: () => { throw new Error('timeout'); } }]) {
      const err = await provider(o).p.getPrice(at(WETH)).catch((e) => e);
      expect(err).toBeInstanceOf(PriceUnavailableError);
      expect(err).not.toBeInstanceOf(PriceDataGapError);
    }
  });
});

describe('OnchainFirstPriceProvider', () => {
  const other = { getPrice: vi.fn(async (asset: AssetIdentity) => ({ asset, price: '7', quoteCurrency: 'USD', timestamp: '', source: 'spot' })) };

  it('asks the second source only for gaps, never after an outage; an unknown chain has no price', async () => {
    const answers = (o: Parameters<typeof provider>[0], asset: AssetIdentity) => new OnchainFirstPriceProvider({ base: provider(o).p }, { base: other as never }).getPrice(asset);
    expect((await answers({}, at(WETH))).source).toMatch(/^uniswap/);
    expect(other.getPrice).not.toHaveBeenCalled();
    expect((await answers({ dollars: 1 }, at(WETH))).source).toBe('spot|fallback:onchain-data-gap');
    other.getPrice.mockClear();
    await expect(answers({ getPoolFails: true }, at(WETH))).rejects.toBeInstanceOf(PriceUnavailableError);
    await expect(answers({}, at(WETH, 'arbitrum'))).rejects.toBeInstanceOf(PriceDataGapError);
    expect(other.getPrice).not.toHaveBeenCalled();
  });
});
