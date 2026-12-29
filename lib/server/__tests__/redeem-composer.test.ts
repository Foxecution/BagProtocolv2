import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionStep } from '@/types/basket-protocol';
import { out, withComposerOn } from '@/lib/blockchain/__tests__/composer-fixtures';

const composeSweep = vi.hoisted(() => vi.fn());
vi.mock('@/lib/bag-composer/compose', () => ({ composeSweep }));

import { buildRedeemComposer, splitReceivedAcrossLegs } from '../redeem-composer';

const WALLET = '0x49da00000000000000000000000000000000fe46';
const MSFT = '0x00000000000000000000000000000000000000a1';
const NVDA = '0x00000000000000000000000000000000000000b2';
const USDG = '0x7e955252e15c84f5768b83c41a71f9eba181802f';
const SPENDER = '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae';

const swap = (address: string, amountRaw: string, symbol: string): ExecutionStep => ({
  action: 'SWAP',
  targetSymbol: symbol,
  route: {
    inputAsset: { chain: 'robinhood', address },
    outputAsset: { chain: 'robinhood', address: USDG },
    sourceChain: 'robinhood',
    destinationChain: 'robinhood',
    inputAmountRaw: amountRaw,
    targetValueRaw: amountRaw,
  } as ExecutionStep['route'],
});
const keep: ExecutionStep = {
  action: 'KEEP',
  targetSymbol: 'USDG',
  route: { ...swap(USDG, '7', 'USDG').route, inputAsset: { chain: 'robinhood', address: USDG } },
};

const answer = (data: Record<string, unknown> = {}) => ({
  outputs: { 'sweep_0.amountOut': out('6000000', '5940000', USDG), 'sweep_1.amountOut': out('4000000', '3960000', USDG) },
  transactionRequest: { to: SPENDER, chainId: 46630, data: '0xdeadbeef', value: '0' },
  approvals: [
    { token: MSFT, spender: SPENDER, amountRaw: '1000' },
    { token: NVDA, spender: SPENDER, amountRaw: '2000' },
  ],
  ...data,
});
beforeEach(() => {
  withComposerOn('robinhood', 'base', 'arbitrum');
  composeSweep.mockReset().mockResolvedValue(answer());
});
afterEach(() => vi.unstubAllEnvs());

const request = (steps: ExecutionStep[]) => ({ steps, walletAddress: WALLET, outputAsset: { chain: 'robinhood' as const, address: USDG }, outputDecimals: 6 });

describe('buildRedeemComposer', () => {
  it.each([['base', 84532], ['arbitrum', 421614]] as const)('binds a %s BAG sale to its own chain and refuses a mixed-chain KEEP leg', async (chain, chainId) => {
    const step = swap(MSFT, '1000', 'A');
    step.route = { ...step.route, sourceChain: chain, destinationChain: chain, inputAsset: { chain, address: MSFT }, outputAsset: { chain, address: USDG } };
    composeSweep.mockResolvedValue(answer({ transactionRequest: { to: SPENDER, chainId, data: '0xdeadbeef', value: '0' }, approvals: [] }));
    const req = { ...request([step]), outputAsset: { chain, address: USDG } };
    expect((await buildRedeemComposer(req))?.composerTransaction.chainId).toBe(chainId);
    composeSweep.mockClear();
    expect(await buildRedeemComposer({ ...req, steps: [step, keep] })).toBeNull();
    expect(composeSweep).not.toHaveBeenCalled();
  });

  it('sells every SWAP leg in one transaction; KEEP legs stay as they are', async () => {
    const built = await buildRedeemComposer(request([swap(MSFT, '1000', 'MSFT'), keep, swap(NVDA, '2000', 'NVDA')]));
    expect(built).not.toBeNull();
    if (!built) return;
    expect(composeSweep.mock.calls[0][0]).toMatchObject({
      inputs: [{ address: MSFT, amountRaw: '1000' }, { address: NVDA, amountRaw: '2000' }],
      // A holder must be able to leave a thin position.
      maxPriceImpactBps: 1500,
    });
    expect(built.composerTransaction).toEqual({
      to: SPENDER,
      data: '0xdeadbeef',
      value: '0',
      chainId: 46630,
      approvals: [
        { token: MSFT, spender: SPENDER, amountRaw: '1000' },
        { token: NVDA, spender: SPENDER, amountRaw: '2000' },
      ],
    });
    expect(built.steps.map((s) => [s.stepIndex, s.action, s.status])).toEqual([
      [0, 'SWAP', 'PENDING'],
      [1, 'KEEP', 'NOT_NEEDED'],
      [2, 'SWAP', 'PENDING'],
    ]);
    // Leg amounts are quotes; BAG's own floor stays unset, the on-chain one is recorded separately.
    expect(built.steps[0]).toMatchObject({ inputAmountRaw: '1000', outputAmountRaw: '6000000', providerEnforcedMinOutputRaw: '5940000', minOutputRaw: null, });
    expect(built.steps[2]).toMatchObject({ inputAmountRaw: '2000', outputAmountRaw: '4000000', providerEnforcedMinOutputRaw: '3960000' });
  });

  it('null when there is nothing to swap, no route, no composer, another chain in the answer, or a leg that is not a sale into the output', async () => {
    const sale = request([swap(MSFT, '1000', 'MSFT')]);
    expect(await buildRedeemComposer(request([keep]))).toBeNull();
    composeSweep.mockRejectedValueOnce(new Error('MSFT: no pool can take this trade'));
    expect(await buildRedeemComposer(sale)).toBeNull();
    composeSweep.mockResolvedValueOnce(answer({ transactionRequest: { to: SPENDER, chainId: 84532, data: '0x', value: '0' } }));
    expect(await buildRedeemComposer(sale)).toBeNull();
    const elsewhere = swap(MSFT, '1000', 'MSFT');
    elsewhere.route.outputAsset = { chain: 'robinhood', address: NVDA };
    expect(await buildRedeemComposer(request([elsewhere]))).toBeNull();
    vi.unstubAllEnvs();
    expect(await buildRedeemComposer(sale)).toBeNull();
  });
});

describe('splitReceivedAcrossLegs', () => {
  it('in proportion to the simulated outputs, remainder to the last leg, summing exactly to what arrived', () => {
    expect(splitReceivedAcrossLegs(BigInt(1000), ['600', '400'])).toEqual(['600', '400']);
    const parts = splitReceivedAcrossLegs(BigInt(1001), ['1', '1', '1']);
    expect(parts).toEqual(['333', '333', '335']);
    expect(splitReceivedAcrossLegs(BigInt(10), [null, '5'])).toEqual(['5', '5']);
  });
});
