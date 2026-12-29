import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, getAddress, zeroAddress, type Hex } from 'viem';
import { buildComposerPurchase } from '@/lib/blockchain/composer';
import { quoteSwapStep } from '@/lib/blockchain/swap-quote';
import { composerFallbackFrom } from '@/lib/blockchain/purchase-quote';
import { BAG_COMPOSER_ABI } from '../abi';
import { composePurchase, composeRebalance, composeSettlementRedeem, composeSweep, findUnsellable, splitByBps, type ComposeDeps } from '../compose';
import { COMPOSER_VENUES, ownComposerAddress } from '../config';
import { BagComposerPriceImpactError } from '../errors';
import type { QuoteRoutes } from '../quoter';

const venues = COMPOSER_VENUES.robinhood;
const COMPOSER = getAddress('0x00000000000000000000000000000000000c0de0');
const USER = '0x1111111111111111111111111111111111111111';
const t = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`) as Hex;
const [A, B, C] = [t(0xa1), t(0xb2), t(0xc3)];

/** Every v3 0.3% pool exists and loses `bps` per hop; everything is worth the same. */
const flat = (bps: number, dead: string[] = []): QuoteRoutes => async (queries) =>
  queries.map((q) => {
    let amount = q.amountIn;
    for (const h of q.hops) {
      if (h.venue !== 0 || h.fee !== 3000 || dead.includes(h.tokenOut) || dead.includes(q.tokenIn)) return BigInt(0);
      amount = (amount * BigInt(10000 - bps)) / BigInt(10000);
    }
    return amount;
  });

const deps = (quote: QuoteRoutes, over: Partial<ComposeDeps> = {}): ComposeDeps => ({
  client: { readContract: async () => BigInt(0) } as never,
  search: { chain: 'robinhood', venues, quote },
  composer: COMPOSER,
  now: () => 1_000_000,
  referenceImpactBps: async () => null,
  ...over,
});
const common = { chain: 'robinhood' as const, signerAddress: USER, slippageBps: 100 };
const purchase = { ...common, inputTokenAddress: venues.stable, inputAmountRaw: '1000000', legs: [{ address: A, weightBps: 3333, symbol: 'A' }, { address: B, weightBps: 6667, symbol: 'B' }] };
const decode = (data: string) => decodeFunctionData({ abi: BAG_COMPOSER_ABI, data: data as Hex });

describe('compose', () => {
  it('spends the exact amount, sets every minimum 1% under its quote and expires in 30 minutes', async () => {
    const built = await composePurchase(purchase, deps(flat(30)));
    const { functionName, args } = decode(built.transactionRequest.data);
    const [legs, deadline] = args as unknown as [{ amountIn: bigint; minOut: bigint; tokenOut: string }[], bigint];
    expect(functionName).toBe('swap');
    expect(legs.map((l) => l.amountIn)).toEqual([BigInt(333300), BigInt(666700)]);
    expect(legs[0].minOut).toBe((((BigInt(333300) * BigInt(9970)) / BigInt(10000)) * BigInt(9900)) / BigInt(10000));
    expect(deadline).toBe(BigInt(1000) + BigInt(1800));
    expect(built.approvals).toEqual([{ token: venues.stable, spender: COMPOSER, amountRaw: '1000000' }]);
  });

  it('sends ETH as value and asks for no approval', async () => {
    const built = await composePurchase({ ...purchase, inputTokenAddress: zeroAddress }, deps(flat(30)));
    expect(built.transactionRequest.value).toBe('1000000');
    expect(built.approvals).toEqual([]);
  });

  it('refuses a swap above the limit until the buyer accepts it, and tells the buyer the number', async () => {
    const err = await composePurchase(purchase, deps(flat(800))).catch((e) => e);
    expect(err).toBeInstanceOf(BagComposerPriceImpactError);
    expect(composerFallbackFrom(err)).toMatchObject({ reason: 'PRICE_IMPACT', priceImpactBps: err.impactBps, maxPriceImpactBps: 500 });
    await expect(composePurchase({ ...purchase, maxPriceImpactBps: 900 }, deps(flat(800)))).resolves.toBeTruthy();
  });

  it('lets a reference price refuse a mispriced pool but never excuse an expensive one', async () => {
    await expect(composePurchase(purchase, deps(flat(30), { referenceImpactBps: async () => 2000 }))).rejects.toThrow(/20\.00%/);
    await expect(composePurchase(purchase, deps(flat(800), { referenceImpactBps: async () => 0 }))).rejects.toThrow(/price impact/);
  });

  it('refuses an amount too small to protect', async () => {
    await expect(composePurchase({ ...purchase, inputAmountRaw: '3' }, deps(flat(30)))).rejects.toThrow();
  });

  it('drops dead inputs from a sale only when asked to', async () => {
    const sale = { ...common, inputs: [{ address: A, amountRaw: '5000', symbol: 'A' }, { address: B, amountRaw: '5000', symbol: 'B' }], outputTokenAddress: venues.stable };
    const quote = flat(30, [A]);
    await expect(composeSweep(sale, deps(quote))).rejects.toThrow(/A: no pool/);
    const built = await composeSweep({ ...sale, skipUnroutable: true }, deps(quote));
    expect(built.kept.map((k) => k.symbol)).toEqual(['B']);
    expect(built.skipped).toMatchObject([{ index: 0, symbol: 'A' }]);
  });

  it('names the tokens that would block a sale: no pool, too costly, or too small', async () => {
    const quote: QuoteRoutes = async (qs) => (await flat(30, [A])(qs)).map((out, i) => ([qs[i].tokenIn, ...qs[i].hops.map((h) => h.tokenOut)].includes(B) ? out / BigInt(2) : out));
    const inputs = [A, B, C, t(0xd4)].map((address, i) => ({ address, symbol: 'ABCD'[i], amountRaw: i === 3 ? '2' : '1000000' }));
    const found = await findUnsellable('robinhood', inputs, venues.stable, 1500, deps(quote));
    expect(found.map((f) => f.symbol)).toEqual(['A', 'B', 'D']);
    expect(found[0].reason).toMatch(/no pool/);
    expect(found[1].reason).toMatch(/lose about/);
  });

  it('gives rebalance buys room for the sales’ slippage as well as their own', async () => {
    const built = await composeRebalance(
      { ...common, sells: [{ address: A, amountRaw: '1000000', symbol: 'A' }, { address: B, amountRaw: '1000000', symbol: 'B' }], buys: [{ address: C, weightBps: 10000, symbol: 'C' }], hubTokenAddress: venues.stable },
      'HUB',
      deps(flat(0))
    );
    const { functionName, args } = decode(built.transactionRequest.data);
    expect(functionName).toBe('rebalance');
    expect((args as unknown as [unknown, unknown, { minOut: bigint }[]])[2][0].minOut).toBe(BigInt(1960200));
  });

  it('sells into ETH without asking for any, and refuses selling a token twice, for itself, or for nothing', async () => {
    const x = (address: string, amountRaw = '5000') => ({ address, amountRaw, symbol: 'X' });
    const sale = { ...common, outputTokenAddress: venues.stable };
    const built = await composeSweep({ ...sale, inputs: [x(A), x(venues.stable)], nativeOutput: true }, deps(flat(30)));
    expect(built.transactionRequest).toMatchObject({ to: COMPOSER, value: '0' });
    expect(built.outputs['sweep_0.amountOut'].resource).toEqual({ kind: 'native' });
    expect(built.approvals.map((a) => [a.token, a.amountRaw])).toEqual([[A, '5000'], [venues.stable, '5000']]);
    await expect(composeSweep({ ...sale, inputs: [x(venues.stable)] }, deps(flat(30)))).rejects.toThrow(/output token/);
    await expect(composeSweep({ ...sale, inputs: [x(A), x(A.toLowerCase())] }, deps(flat(30)))).rejects.toThrow(/listed twice/);
    await expect(composeSweep({ ...sale, inputs: [x(A, '0')] }, deps(flat(30)))).rejects.toThrow(/positive integer/);
  });

  it('settles a fee-paying sale with the attested values, handing over held stablecoin unswapped', async () => {
    const bytes = (b: string) => `0x${b.repeat(32)}` as Hex;
    const settle = { redemptionId: bytes('aa'), user: USER as Hex, creator: t(0xc1), rootCreator: t(0xa1), contextHash: bytes('cc'), consumedBasis: BigInt(2_000_000), lossCarry: BigInt(0), feeRateBps: BigInt(1000), minUserProceeds: BigInt(990_000), deadline: BigInt(1_791_221_521), r: bytes('11'), vs: bytes('22') };
    const request = { ...common, inputs: [{ address: A, amountRaw: '1000000', symbol: 'A' }, { address: venues.stable, amountRaw: '500', symbol: 'USDG' }], outputTokenAddress: venues.stable, settlementAddress: t(0x5e1), settle };
    const built = await composeSettlementRedeem(request, deps(flat(30)));
    const { functionName, args } = decode(built.transactionRequest.data);
    const [legs, settlement, attested] = args as unknown as [{ amountIn: bigint; minOut: bigint; hops: unknown[] }[], string, Record<string, unknown>];
    expect(functionName).toBe('sellAndSettle');
    expect(settlement).toBe(t(0x5e1));
    expect(legs.map((l) => [l.amountIn, l.hops.length])).toEqual([[BigInt(1000000), 1], [BigInt(500), 0]]);
    expect(legs[1].minOut).toBe(BigInt(500));
    expect(attested).toMatchObject({ creator: t(0xc1), rootCreator: t(0xa1), minUserProceeds: BigInt(990_000), feeRateAndDeadline: (BigInt(1_791_221_521) << BigInt(16)) | BigInt(1000) });
    expect(built.userProxy).toBe(COMPOSER);
    await expect(composeSettlementRedeem({ ...request, settle: { ...settle, user: t(0xbad) } }, deps(flat(30)))).rejects.toThrow(/user it pays/);
  });

  it('splits by whole bps with the remainder on the last share', () => {
    expect(splitByBps(BigInt(100), [3333, 3333, 3334])).toEqual([BigInt(33), BigInt(33), BigInt(34)]);
    expect(() => splitByBps(BigInt(100), [5000, 4999])).toThrow();
  });
});

describe('the switch', () => {
  beforeEach(() => vi.stubEnv('BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('is off without an address, on per chain with one, and refuses a malformed one', () => {
    expect(ownComposerAddress('robinhood')).toBeNull();
    vi.stubEnv('BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET', COMPOSER);
    expect(ownComposerAddress('robinhood')).toBe(COMPOSER);
    expect(ownComposerAddress('base')).toBeNull();
    expect(ownComposerAddress('arbitrum')).toBeNull();
    vi.stubEnv('BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET', 'nope');
    expect(() => ownComposerAddress('robinhood')).toThrow(/BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET/);
  });

  it('asks only the chain’s node: a purchase and a quote reach nothing else', async () => {
    vi.stubEnv('BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET', COMPOSER);
    vi.stubEnv('ROBINHOOD_TESTNET_RPC_URL', 'http://node.test');
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      urls.push(String(url instanceof Request ? url.url : url));
      throw new Error('offline');
    });
    // The gas price is asked next to the quote and keeps retrying after the quote has failed. Its warnings are expected,
    // and one written while the runner closes this file fails the whole run. For the same reason fetch stays stubbed:
    // this is the file's last test.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(buildComposerPurchase(purchase)).rejects.toThrow();
    const asset = (address: string) => ({ chain: 'robinhood', address }) as never;
    const quoted = await quoteSwapStep(asset(venues.stable), asset(A), 'robinhood' as never, 'robinhood' as never, '1000', 100);
    expect(quoted.error?.code).toBe('PROVIDER_ERROR');
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.map((u) => new URL(u).host).filter((h) => h !== 'node.test' && h !== 'rpc.testnet.chain.robinhood.com')).toEqual([]);
  }, 30_000);
});
