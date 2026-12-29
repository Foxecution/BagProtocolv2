import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// "Is this rebalance worth its cost?": by default a plan that loses more than 2% of what it moves is refused and shown.

const TSLA = '0x322f0929c4625ed5bad873c95208d54e1c003b2d';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const E18 = BigInt(10) ** BigInt(18);

const load = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/rebalance-preview', () => ({ loadRebalancePreview: load }));
const composeRebalance = vi.hoisted(() => vi.fn());
vi.mock('@/lib/bag-composer/compose', () => ({ composeRebalance }));

import { out, withComposerOn } from '@/lib/blockchain/__tests__/composer-fixtures';
import { quoteRebalance, rebalanceCost } from '../rebalance-quote';

const order = (address: string, side: 'BUY' | 'SELL') => ({ asset: { chain: 'robinhood', address }, symbol: address, side, value: '10', quantityRaw: (BigInt(10) * E18).toString(), decimals: 18 });
/** Moves $10 and receives `outBps` of what $10 buys at the verified price. */
const run = (outBps: number, acceptedPriceImpactBps?: number) => {
  const received = (BigInt(10) * E18 * BigInt(outBps)) / BigInt(10_000);
  const to = '0x0a6baefc776477c494ab8b0a288881a7b72196f7';
  composeRebalance.mockResolvedValueOnce({
    shape: 'ONE_SELL',
    outputs: { 'rb_buy_0.amountOut': out(received, received), 'rb_sell_0.amountOut': out(received, received) },
    transactionRequest: { to, chainId: 46630, data: '0xdeadbeef', value: '0' },
    userProxy: to,
    priceImpact: { impactBps: 10 },
    approvals: [],
  });
  return quoteRebalance({} as never, {} as never, {} as never, { userId: 'u', walletAddress: '0x49dadd8212128bdf6752351bf70f6a5d8b73fe46' }, 'b', { acceptedPriceImpactBps });
};

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  composeRebalance.mockReset();
  withComposerOn('robinhood');
  load.mockReset();
  load.mockResolvedValue({
    ok: true,
    bag: { id: 'b', chain: 'robinhood' },
    recipe: { rebalanceRule: { maxSlippageBps: 100, driftThresholdBps: 500 } },
    holdings: [{ chain: 'robinhood', address: TSLA, decimals: 18, quantityRaw: (BigInt(60) * E18).toString(), sellableRaw: (BigInt(60) * E18).toString() }],
    symbols: {},
    preview: { status: 'OK', targetVersion: 2, requiresRebalance: true, orders: [order(TSLA, 'SELL'), order(NVDA, 'BUY')], allocations: [], driftThresholdBps: 500, maxAbsDriftBps: 1000, navQuote: '100', quoteCurrency: 'USD' },
  });
});

describe('rebalanceCost', () => {
  const buy = (value: string, quantityRaw: string | null, expectedOutRaw: string | null) => ({ value, quantityRaw, expectedOutRaw });
  it('is the value sold minus the value received at the verified prices, rounded against the trade', () => {
    expect(rebalanceCost([{ value: '100' }], [buy('60', '1000', '990'), buy('40', '500', '500')])).toMatchObject({ costBps: 60 });
    expect(rebalanceCost([{ value: '3' }], [buy('3', '30000', '29999')])!.costBps).toBe(1);
  });
  it('is never negative, and unknown when a leg cannot be valued', () => {
    expect(rebalanceCost([{ value: '100' }], [buy('100', '1000', '1010')])).toMatchObject({ costUsd: BigInt(0), costBps: 0 });
    expect(rebalanceCost([{ value: '100' }], [buy('100', null, '1010')])).toBeNull();
    expect(rebalanceCost([{ value: '100' }], [buy('100', '1000', null)])).toBeNull();
    expect(rebalanceCost([], [])).toBeNull();
  });
});

describe('a rebalance runs only when it is worth its cost', () => {
  it('shows the cost of one that is', async () => {
    expect(await run(9_900)).toMatchObject({ ok: true, cost: { costBps: 100, movedUsd: '10', costUsd: '0.1' } });
    expect(await run(9_800)).toMatchObject({ ok: true, cost: { costBps: 200 } });
  });
  it('refuses one above 2%, says what it would cost and offers that exact cost for acceptance', async () => {
    const r = await run(9_600);
    expect(r).toMatchObject({ ok: false, status: 422, acceptablePriceImpactBps: 400 });
    if (!r.ok) expect(r.error).toMatch(/\$0\.40 \(4\.00%\) to move \$10\.00/);
  });
  it('runs it once the investor accepted that cost, but not when it has grown past it', async () => {
    expect(await run(9_600, 400)).toMatchObject({ ok: true, cost: { costBps: 400 } });
    expect(await run(9_300, 400)).toMatchObject({ ok: false, status: 422, acceptablePriceImpactBps: 700 });
  });
  it('above 10% there is nothing to accept', async () => {
    expect(await run(8_500, 1_000)).toMatchObject({ ok: false, status: 422, acceptablePriceImpactBps: null });
  });
});
