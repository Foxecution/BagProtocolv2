import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// quoteRebalance: the preview (mocked) turned into a rebalance request (only the engine's answer is fake).
// The compiled transaction must never leave this function.

const TSLA = '0x322f0929c4625ed5bad873c95208d54e1c003b2d';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const AMKR = '0xaaaa000000000000000000000000000000000001';
const SIGNER = '0x49dadd8212128bdf6752351bf70f6a5d8b73fe46';
const E18 = BigInt(10) ** BigInt(18);

const load = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/rebalance-preview', () => ({ loadRebalancePreview: load }));
const composeRebalance = vi.hoisted(() => vi.fn());
vi.mock('@/lib/bag-composer/compose', () => ({ composeRebalance }));

import { out, withComposerOn } from '@/lib/blockchain/__tests__/composer-fixtures';
import { BAG_CHAINS } from '@/lib/config/chains';
import { quoteRebalance, weightsFromValues } from '../rebalance-quote';

const order = (address: string, side: 'BUY' | 'SELL', value: string, quantityRaw: string | null) => ({ asset: { chain: 'robinhood', address }, symbol: address, side, value, quantityRaw, decimals: 18 });
function loaded(orders: ReturnType<typeof order>[], over: Record<string, unknown> = {}) {
  return {
    ok: true,
    bag: { id: 'b', chain: 'robinhood' },
    recipe: { rebalanceRule: { maxSlippageBps: 100, driftThresholdBps: 500 } },
    holdings: [
      { chain: 'robinhood', address: TSLA, decimals: 18, quantityRaw: (BigInt(60) * E18).toString(), sellableRaw: (BigInt(60) * E18).toString() },
      { chain: 'robinhood', address: NVDA, decimals: 18, quantityRaw: (BigInt(40) * E18).toString(), sellableRaw: (BigInt(40) * E18).toString() },
    ],
    symbols: { [`robinhood:${TSLA}`]: 'TSLA', [`robinhood:${NVDA}`]: 'NVDA', [`robinhood:${AMKR}`]: 'AMKR' },
    preview: { status: 'OK', targetVersion: 2, requiresRebalance: true, orders, allocations: [], driftThresholdBps: 500, maxAbsDriftBps: 1000, navQuote: '100', quoteCurrency: 'USD' },
    ...over,
  };
}

const TO = '0x0a6baefc776477c494ab8b0a288881a7b72196f7';
function composer(produced: Record<string, { amountOut: string; amountOutMin: string }>) {
  composeRebalance.mockResolvedValue({
    shape: 'ONE_SELL',
    outputs: Object.fromEntries(Object.entries(produced).map(([k, v]) => [k, out(v.amountOut, v.amountOutMin)])),
    transactionRequest: { to: TO, chainId: 46630, data: '0xdeadbeef', value: '0' },
    userProxy: TO,
    priceImpact: { impactBps: 30 },
    approvals: [{ token: TSLA, spender: TO, amountRaw: (BigInt(10) * E18).toString() }],
  });
}
const run = () => quoteRebalance({} as never, {} as never, {} as never, { userId: 'u', walletAddress: SIGNER }, 'b');

beforeEach(() => {
  load.mockReset();
  composeRebalance.mockReset().mockImplementation(async (_request: unknown, shape: string) => ({ shape }));
  withComposerOn('robinhood');
});
afterEach(() => vi.unstubAllEnvs());

describe('weightsFromValues', () => {
  it('splits by value into whole bps that sum to exactly 10000', () => {
    expect(weightsFromValues([BigInt(1), BigInt(1), BigInt(1)])).toEqual([3334, 3333, 3333]);
    expect(weightsFromValues([BigInt(3), BigInt(1)])).toEqual([7500, 2500]);
    expect(weightsFromValues([BigInt(1), BigInt(1_000_000)]).reduce((a, b) => a + b, 0)).toBe(10000);
  });
});

describe('quoteRebalance', () => {
  it.each(['base', 'arbitrum'] as const)('runs on %s with that network\'s own stablecoin between sales and purchases', async (chain) => {
    withComposerOn(chain);
    const trade = [order(TSLA, 'SELL', '10', (BigInt(10) * E18).toString()), order(NVDA, 'BUY', '10', (BigInt(10) * E18).toString())];
    load.mockResolvedValue(loaded(trade, { bag: { id: 'b', chain } }));
    composer({ 'rb_buy_0.amountOut': { amountOut: '9900000000000000000', amountOutMin: '9801000000000000000' } });
    expect(await run()).toMatchObject({ ok: true });
    expect(composeRebalance.mock.calls[0][0]).toMatchObject({ chain, hubTokenAddress: BAG_CHAINS[chain].sweepOutputToken.address });
  });

  it('goes through WETH when the strategy trades the stablecoin itself', async () => {
    withComposerOn('base');
    const { sweepOutputToken, wrappedNativeAddress } = BAG_CHAINS.base;
    load.mockResolvedValue(loaded([order(TSLA, 'SELL', '10', (BigInt(10) * E18).toString()), order(sweepOutputToken.address, 'BUY', '10', '10000000')], { bag: { id: 'b', chain: 'base' } }));
    composer({ 'rb_buy_0.amountOut': { amountOut: '9900000', amountOutMin: '9801000' } });
    await run();
    expect(composeRebalance.mock.calls[0][0]).toMatchObject({ hubTokenAddress: wrappedNativeAddress });
  });

  it('refuses a network without a composer', async () => {
    load.mockResolvedValue(loaded([], { bag: { id: 'b', chain: 'stellar' } }));
    expect(await run()).toMatchObject({ ok: false, status: 503 });
    expect(composeRebalance).not.toHaveBeenCalled();
  });

  it('one sell, one buy: sells exactly the planned amount and reports the buy’s expected and minimum output, never the transaction', async () => {
    load.mockResolvedValue(loaded([order(TSLA, 'SELL', '10', (BigInt(10) * E18).toString()), order(NVDA, 'BUY', '10', (BigInt(10) * E18).toString())]));
    composer({ 'rb_buy_0.amountOut': { amountOut: '9900000000000000000', amountOutMin: '9801000000000000000' } });
    const r = await run();
    expect(r).toMatchObject({
      ok: true,
      targetVersion: 2,
      shape: 'ONE_SELL',
      sells: [{ address: TSLA, symbol: 'TSLA', amountRaw: (BigInt(10) * E18).toString() }],
      buys: [{ address: NVDA, symbol: 'NVDA', weightBps: 10000, expectedOutRaw: '9900000000000000000', minOutRaw: '9801000000000000000' }],
      slippageBps: 100,
      priceImpactBps: 30,
      approvalsNeeded: 1,
    });
    expect(JSON.stringify(r)).not.toMatch(/deadbeef|transactionRequest|"data"/);
    expect(composeRebalance.mock.calls[0][0]).toMatchObject({ sells: [{ address: TSLA, amountRaw: (BigInt(10) * E18).toString() }], signerAddress: SIGNER, maxPriceImpactBps: 500 });
  });

  it('splits the proceeds across several buys by planned value', async () => {
    load.mockResolvedValue(loaded([order(TSLA, 'SELL', '30', (BigInt(30) * E18).toString()), order(NVDA, 'BUY', '20', null), order(AMKR, 'BUY', '10', null)]));
    composer({ 'rb_buy_0.amountOut': { amountOut: '1', amountOutMin: '1' }, 'rb_buy_1.amountOut': { amountOut: '2', amountOutMin: '1' } });
    const r = await run();
    expect(r.ok && r.buys.map((b) => [b.symbol, b.weightBps])).toEqual([
      ['NVDA', 6667],
      ['AMKR', 3333],
    ]);
  });

  it('refuses before asking for a route: no composer, within tolerance, a preview that is not OK, a sell above what the wallet holds', async () => {
    vi.unstubAllEnvs();
    load.mockResolvedValue(loaded([]));
    expect(await run()).toMatchObject({ ok: false, status: 503 });
    withComposerOn('robinhood');
    load.mockResolvedValue(loaded([], { preview: { status: 'OK', requiresRebalance: false, orders: [] } }));
    expect(await run()).toMatchObject({ ok: false, status: 409 });
    load.mockResolvedValue(loaded([], { preview: { status: 'UNREADABLE_BALANCES' } }));
    expect(await run()).toMatchObject({ ok: false, status: 409 });
    load.mockResolvedValue(loaded([order(TSLA, 'SELL', '70', (BigInt(70) * E18).toString()), order(NVDA, 'BUY', '70', null)]));
    expect(await run()).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/more TSLA than your wallet holds/) });
    load.mockResolvedValue({ ok: false, status: 404, error: 'Bag not found.' });
    expect(await run()).toMatchObject({ ok: false, status: 404 });
    expect(composeRebalance).not.toHaveBeenCalled();
  });
});
