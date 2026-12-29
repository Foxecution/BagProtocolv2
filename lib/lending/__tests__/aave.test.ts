import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, maxUint256, type Log } from 'viem';
import { AAVE_MARKETS, aaveMarket, aaveReserve } from '../aave-markets';
import { AAVE_POOL_ABI, buildDeposit, buildWithdraw, readPoolEvents } from '../aave-pool';
import { RAY, bagDeposit, decodeReserveConfig, supplyRoomRaw, type AaveFlow } from '../aave-math';

const n = BigInt;
const base = aaveMarket('base')!;
const WETH = '0x4200000000000000000000000000000000000006';
const ME = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

describe('pinned markets', () => {
  it('every address is checksummed and unique', () => {
    for (const m of Object.values(AAVE_MARKETS)) {
      const all = [m.pool, ...m.reserves.flatMap((r) => [r.asset, r.aToken])];
      for (const a of all) expect(getAddress(a)).toBe(a);
      expect(new Set(all.map((a) => a.toLowerCase())).size).toBe(all.length);
    }
  });
  it('Robinhood Chain has no market', () => {
    expect(aaveMarket('robinhood')).toBeNull();
    expect(aaveMarket('constructor')).toBeNull();
    expect(aaveReserve('base', WETH.toUpperCase().replace('0X', '0x'))?.symbol).toBe('WETH');
  });
});

describe('transactions', () => {
  const inner = (data: string) => (decodeFunctionData({ abi: AAVE_POOL_ABI, data: data as `0x${string}` }).args as [`0x${string}`[]])[0].map((d) => decodeFunctionData({ abi: AAVE_POOL_ABI, data: d }));
  it('a basket deposit is one pool call, credited to the owner, with exact approvals to the pool only', () => {
    const z = buildDeposit(base, 84532, ME, [{ asset: WETH, amountRaw: n(5) }, { asset: base.reserves[1].asset, amountRaw: n(7) }]);
    expect(z.transaction).toMatchObject({ to: base.pool, value: '0', chainId: 84532 });
    expect(z.approvals).toEqual([{ token: WETH, spender: base.pool, amountRaw: '5' }, { token: base.reserves[1].asset, spender: base.pool, amountRaw: '7' }]);
    expect(inner(z.transaction.data).map((c) => [c.functionName, c.args])).toEqual([
      ['supply', [WETH, n(5), ME, 0]],
      ['supply', [base.reserves[1].asset, n(7), ME, 0]],
    ]);
  });
  it('a withdrawal pays the owner and needs no approval', () => {
    const z = buildWithdraw(base, 84532, ME, [{ asset: WETH, amountRaw: 'MAX' }]);
    expect(z.approvals).toEqual([]);
    expect(inner(z.transaction.data)[0].args).toEqual([WETH, maxUint256, ME]);
  });
  it('a pool without multicall gets the plain call, and only one token at a time', () => {
    const arb = aaveMarket('arbitrum')!;
    const leg = { asset: arb.reserves[0].asset, amountRaw: n(5) };
    const z = buildDeposit(arb, 421614, ME, [leg]);
    expect(decodeFunctionData({ abi: AAVE_POOL_ABI, data: z.transaction.data as `0x${string}` })).toEqual({ functionName: 'supply', args: [leg.asset, n(5), ME, 0] });
    expect(() => buildDeposit(arb, 421614, ME, [leg, leg])).toThrow('one token per transaction');
  });
  it('refuses empty and zero amounts', () => {
    expect(() => buildDeposit(base, 84532, ME, [])).toThrow();
    expect(() => buildDeposit(base, 84532, ME, [{ asset: WETH, amountRaw: n(0) }])).toThrow();
  });
});

describe('readPoolEvents', () => {
  const log = (logIndex: number, address: string, topics: unknown, data: `0x${string}`) => ({ address, topics, data, logIndex }) as unknown as Log;
  const updated = (i: number, index: bigint, address = base.pool as string) =>
    log(i, address, encodeEventTopics({ abi: AAVE_POOL_ABI, eventName: 'ReserveDataUpdated', args: { reserve: WETH } }), encodeAbiParameters(Array(5).fill({ type: 'uint256' }), [n(0), n(0), n(0), index, n(0)]));
  const supply = (i: number, who: `0x${string}`, amount: bigint, address = base.pool as string) =>
    log(i, address, encodeEventTopics({ abi: AAVE_POOL_ABI, eventName: 'Supply', args: { reserve: WETH, onBehalfOf: who, referralCode: 0 } }), encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [ME, amount]));
  it('reads own deposits with their index; ignores other owners and other contracts', () => {
    const logs = [updated(1, RAY), supply(2, ME, n(10)), supply(3, OTHER, n(99)), updated(4, n(5), OTHER), supply(5, ME, n(77), OTHER)];
    expect(readPoolEvents(base, ME, logs)).toEqual([{ kind: 'SUPPLY', asset: WETH, amountRaw: n(10), index: RAY, logIndex: 2 }]);
  });
});

describe('bagDeposit', () => {
  const f = (bagId: string, kind: AaveFlow['kind'], amount: number, indexPct = 100): AaveFlow => ({ bagId, asset: WETH, kind, amountRaw: n(amount), index: (RAY * n(indexPct)) / n(100) });
  const at = (pct: number) => (RAY * n(pct)) / n(100);
  it('value grows with the index and the growth is the yield', () => {
    expect(bagDeposit([f('a', 'SUPPLY', 1000)], 'a', WETH, n(1000), at(110))).toMatchObject({ valueRaw: n(1100), earnedRaw: n(100) });
  });
  it('aTokens from elsewhere never count as this Bag\'s yield', () => {
    expect(bagDeposit([f('a', 'SUPPLY', 1000)], 'a', WETH, n(9000), at(110)).earnedRaw).toBe(n(100));
  });
  it('splits a shared aToken by what each Bag deposited, at its own index', () => {
    const flows = [f('a', 'SUPPLY', 1000), f('b', 'SUPPLY', 1100, 110)];
    expect(bagDeposit(flows, 'a', WETH, n(2000), at(121)).earnedRaw).toBe(n(210));
    expect(bagDeposit(flows, 'b', WETH, n(2000), at(121)).earnedRaw).toBe(n(110));
  });
  it('keeps the yield after everything is withdrawn', () => {
    const d = bagDeposit([f('a', 'SUPPLY', 1000), f('a', 'WITHDRAW', 1100, 110)], 'a', WETH, n(0), at(150));
    expect(d).toMatchObject({ valueRaw: n(0), earnedRaw: n(100) });
  });
  it('aTokens that left outside BAG make the yield unknown, not negative', () => {
    expect(bagDeposit([f('a', 'SUPPLY', 1000)], 'a', WETH, n(400), at(110))).toMatchObject({ valueRaw: n(440), earnedRaw: null });
  });
});

describe('reserve configuration', () => {
  it('reads flags and the supply cap', () => {
    const bits = (n(1) << n(56)) | (n(1) << n(57)) | (n(125000) << n(116));
    const cfg = decodeReserveConfig(bits);
    expect(cfg).toEqual({ active: true, frozen: true, paused: false, supplyCap: n(125000) });
    expect(supplyRoomRaw(cfg, 6, n(124999000000))).toBe(n(1000000));
    expect(supplyRoomRaw(cfg, 6, n(999999000000))).toBe(n(0));
    expect(supplyRoomRaw({ ...cfg, supplyCap: n(0) }, 6, n(1))).toBeNull();
  });
});
