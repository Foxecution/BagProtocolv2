import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionStep } from '@/types/basket-protocol';

// The legacy (pre-compiler) Composer path must persist real decimals on
// every step: accounting only credits holdings for steps that have them,
// but mints shares regardless.

const buildComposerPurchaseMock = vi.fn();

vi.mock('../composer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composer')>();
  return {
    buildComposerPurchase: (...a: unknown[]) => buildComposerPurchaseMock(...a),
    isComposerEligible: () => true,
    ComposerIneligibleError: class extends Error {},
    // The real readers: the test feeds them a live-shaped `outputs` map.
    composerLegEnforcedMinOutputRaw: actual.composerLegEnforcedMinOutputRaw,
    composerLegSimulatedOutputRaw: actual.composerLegSimulatedOutputRaw,
  };
});

const { buildPurchaseIntentSteps, composerFallbackFrom } = await import('../purchase-quote');
const { out, priceImpactError } = await import('./composer-fixtures');

const USDC = { chain: 'base', address: '0xusdc' } as const;
const WETH = { chain: 'base', address: '0xweth' } as const;

function step(action: 'KEEP' | 'SWAP', outputAsset: { chain: string; address: string }, amount: string): ExecutionStep {
  return {
    action,
    targetSymbol: action === 'KEEP' ? 'USDC' : 'WETH',
    route: {
      inputAsset: USDC,
      inputAmountRaw: amount,
      outputAsset,
      targetValueRaw: amount,
      sourceChain: 'base',
      destinationChain: 'base',
    },
  } as ExecutionStep;
}

const composerResult = {
  transactionRequest: { to: '0xcomposer', data: '0xdead', value: '0', chainId: 84532 },
  userProxy: '0xproxy',
  // Live API shape: keyed by output port (`swap_0.amountOut`).
  outputs: { 'swap_0.amountOut': out(BigInt(5) * BigInt(10) ** BigInt(17)) },
};

beforeEach(() => {
  vi.clearAllMocks();
  buildComposerPurchaseMock.mockResolvedValue(composerResult);
});

describe('buildPurchaseIntentSteps — Composer legs from the SDK partition planner', () => {
  it('orders legs by token address and reads each step\'s output from ITS leg, whatever the recipe order', async () => {
    const ZED = { chain: 'base', address: '0xzed' } as const;
    const ABC = { chain: 'base', address: '0xabc' } as const;
    buildComposerPurchaseMock.mockResolvedValue({
      ...composerResult,
      // swap_0 is 0xabc (sorted first), swap_1 is 0xzed.
      outputs: { 'swap_0.amountOut': out(111, 110), 'swap_1.amountOut': out(999, 990) },
    });
    const result = await buildPurchaseIntentSteps([step('SWAP', ZED, '700000'), step('SWAP', ABC, '300000')], '0xwallet', 6, {
      slippageBps: 100,
      resolveOutputDecimals: () => 18,
    });
    expect(buildComposerPurchaseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        inputAmountRaw: '1000000',
        legs: [
          { address: '0xabc', weightBps: 3000, symbol: 'WETH' },
          { address: '0xzed', weightBps: 7000, symbol: 'WETH' },
        ],
      })
    );
    expect(result.steps.map((st) => [st.outputAsset.address, st.outputAmountRaw, st.providerEnforcedMinOutputRaw])).toEqual([
      ['0xzed', '999', '990'],
      ['0xabc', '111', '110'],
    ]);
  });
});

describe('buildPurchaseIntentSteps — Composer path decimals', () => {
  it('stores the recipe decimals on SWAP steps and the input decimals on KEEP steps', async () => {
    const result = await buildPurchaseIntentSteps([step('KEEP', USDC, '400000'), step('SWAP', WETH, '600000')], '0xwallet', 6, {
      slippageBps: 100,
      resolveOutputDecimals: (a) => (a.address === WETH.address ? 18 : null),
    });

    expect(result.composerTransaction).not.toBeNull();
    expect(result.steps[0]).toMatchObject({ action: 'KEEP', outputDecimals: 6 });
    expect(result.steps[1]).toMatchObject({ action: 'SWAP', outputDecimals: 18, status: 'PENDING' });
    // The simulated output is read from the port-keyed entry (it used to be looked up by node id and came back null).
    expect(result.steps[1].outputAmountRaw).toBe('500000000000000000');
  });

  it('is refused when an output asset has no known decimals', async () => {
    const result = await buildPurchaseIntentSteps([step('SWAP', WETH, '600000')], '0xwallet', 6, {
      slippageBps: 100,
      resolveOutputDecimals: () => null,
    });

    expect(buildComposerPurchaseMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ composerTransaction: null, allSwapsQuoted: false, firstFailure: { failureCode: 'UNSUPPORTED_ROUTE' }, steps: [{ status: 'FAILED', failureCode: 'UNSUPPORTED_ROUTE' }] });
  });

  it('records the swap\'s provider-enforced minimum on the Composer step, leaving BAG\'s minOutputRaw unset', async () => {
    buildComposerPurchaseMock.mockResolvedValue({
      ...composerResult,
      // Live API shape: keyed by output port.
      outputs: { 'swap_0.amountOut': out(500, 495) },
    });
    const result = await buildPurchaseIntentSteps([step('KEEP', USDC, '400000'), step('SWAP', WETH, '600000')], '0xwallet', 6, {
      slippageBps: 100,
      resolveOutputDecimals: (a) => (a.address === WETH.address ? 18 : null),
    });

    expect(result.steps[1]).toMatchObject({ action: 'SWAP', providerEnforcedMinOutputRaw: '495', minOutputRaw: null });
    expect(result.steps[0].providerEnforcedMinOutputRaw ?? null).toBeNull();
  });
});

describe('Composer refusal -> failed intent with the reason, never one route per asset', () => {
  const opts = { slippageBps: 100, resolveOutputDecimals: () => 18 };

  it('does not quote per-asset routes; returns the price-impact refusal as a failure', async () => {
    buildComposerPurchaseMock.mockRejectedValue(priceImpactError(551));
    const result = await buildPurchaseIntentSteps([step('SWAP', WETH, '600000')], '0xwallet', 6, opts);

    expect(result.composerTransaction).toBeNull();
    expect(result.allSwapsQuoted).toBe(false);
    expect(result.firstFailure?.failureCode).toBe('SLIPPAGE_EXCEEDED');
    expect(result.composerFallback).toEqual({
      reason: 'PRICE_IMPACT',
      message: priceImpactError(551).message,
      priceImpactBps: 551,
      maxPriceImpactBps: 500,
      inputUsd: null,
      outputUsd: null,
      kind: 'price_impact_exceeded',
    });
  });

  it('a successful Composer compile carries no fallback notice', async () => {
    const result = await buildPurchaseIntentSteps([step('SWAP', WETH, '600000')], '0xwallet', 6, opts);
    expect(result.composerTransaction).not.toBeNull();
    expect(result.composerFallback ?? null).toBeNull();
  });

  it('any other Composer failure is reported as UNAVAILABLE with no invented figures', () => {
    expect(composerFallbackFrom(new Error('network down'))).toEqual({
      reason: 'UNAVAILABLE',
      message: 'network down',
      priceImpactBps: null,
      maxPriceImpactBps: null,
      inputUsd: null,
      outputUsd: null,
      kind: null,
    });
  });

  it('classifies by the typed error, not by its words', () => {
    expect(composerFallbackFrom(new Error(priceImpactError(551).message)).reason).toBe('UNAVAILABLE');
  });

  it('passes an accepted price-impact limit to Composer', async () => {
    await buildPurchaseIntentSteps([step('SWAP', WETH, '600000')], '0xwallet', 6, { ...opts, maxPriceImpactBps: 651 });
    expect(buildComposerPurchaseMock).toHaveBeenCalledWith(expect.objectContaining({ maxPriceImpactBps: 651 }));
  });
});

describe('buildPurchaseIntentSteps — native ETH input', () => {
  it('builds ONE Composer transaction for a native-ETH payment (ETH as the tx value)', async () => {
    const ETH = { chain: 'base', address: '0x0000000000000000000000000000000000000000' } as const;
    buildComposerPurchaseMock.mockResolvedValue({ ...composerResult, transactionRequest: { ...composerResult.transactionRequest, value: '50000000000000000' }, approvals: [] });
    const ethStep = { ...step('SWAP', WETH, '50000000000000000'), route: { ...step('SWAP', WETH, '50000000000000000').route, inputAsset: ETH } } as ExecutionStep;
    const result = await buildPurchaseIntentSteps([ethStep], '0xwallet', 18, {
      slippageBps: 100,
      resolveOutputDecimals: () => 18,
    });
    expect(buildComposerPurchaseMock).toHaveBeenCalledWith(expect.objectContaining({ inputTokenAddress: ETH.address, inputAmountRaw: '50000000000000000' }));
    expect(result.composerTransaction).toMatchObject({ value: '50000000000000000' });
    expect(result.allSwapsQuoted).toBe(true);
  });
});

describe('buildPurchaseIntentSteps — nothing to swap', () => {
  it('a deposit that is only kept needs no transaction and is not a failure', async () => {
    const result = await buildPurchaseIntentSteps([step('KEEP', USDC, '400000')], '0xwallet', 6, { slippageBps: 100, resolveOutputDecimals: () => 6 });
    expect(result).toMatchObject({ composerTransaction: null, allSwapsQuoted: true, firstFailure: null, steps: [{ status: 'NOT_NEEDED', outputDecimals: 6 }] });
    expect(buildComposerPurchaseMock).not.toHaveBeenCalled();
  });
});
