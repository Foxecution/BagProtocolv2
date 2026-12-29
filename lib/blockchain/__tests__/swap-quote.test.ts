import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainId, ExecutionPlan, ExecutionStep } from '@/types/basket-protocol';

const quoteOwnSwap = vi.fn();
vi.mock('@/lib/bag-composer/compose', () => ({ quoteOwnSwap: (...args: unknown[]) => quoteOwnSwap(...args) }));

const { bagExecutionAdapter, PREVIEW_QUOTE_TIMEOUT_MS } = await import('../swap-quote');

const USDC = { chain: 'base' as const, address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' };
const TOKEN = '0x1111111111111111111111111111111111111111';

const step = (action: 'SWAP' | 'KEEP', over: Partial<ExecutionStep['route']> = {}): ExecutionStep => ({
  action,
  targetSymbol: 'T',
  route: { inputAsset: USDC, inputAmountRaw: '40000000', outputAsset: action === 'KEEP' ? USDC : { chain: 'base', address: TOKEN }, targetValueRaw: '40000000', sourceChain: 'base', destinationChain: 'base', slippageBps: 100, ...over },
});
const plan = (...steps: ExecutionStep[]): ExecutionPlan => ({ bagId: 'b', inputAsset: USDC, inputAmountRaw: '100000000', steps, unallocatedRaw: '0' });
const quoted = { amountOut: BigInt(1000), outputDecimals: 18, route: 'Uniswap v3', costBps: 25 };
const quoteOne = async (s: ExecutionStep) => (await bagExecutionAdapter.quoteExecutionPlan(plan(s))).steps[0];

beforeEach(() => {
  quoteOwnSwap.mockReset().mockResolvedValue(quoted);
  for (const c of ['BASE', 'ARBITRUM']) vi.stubEnv(`BAG_COMPOSER_ADDRESS_${c}_TESTNET`, '0x00000000000000000000000000000000000c0de0');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('bagExecutionAdapter', () => {
  it('quotes every swap in order and never a KEEP step', async () => {
    const { steps } = await bagExecutionAdapter.quoteExecutionPlan(plan(step('SWAP'), step('KEEP'), step('SWAP', { inputAmountRaw: '123456789012345678901234567890' })));
    expect(steps.map((s) => [s.step.action, s.quote?.outputAmountRaw ?? null, s.error])).toEqual([['SWAP', '1000', null], ['KEEP', null, null], ['SWAP', '1000', null]]);
    expect(quoteOwnSwap.mock.calls.map((c) => c[3])).toEqual(['40000000', '123456789012345678901234567890']);
  });

  it('reports the minimum the slippage limit allows, the route and its cost', async () => {
    expect((await quoteOne(step('SWAP'))).quote).toMatchObject({ provider: 'bag', outputAmountRaw: '1000', minOutputRaw: '990', outputDecimals: 18, route: 'Uniswap v3', priceImpact: 0.0025 });
  });

  it('keeps the same address on two chains apart', async () => {
    await bagExecutionAdapter.quoteExecutionPlan(plan(step('SWAP'), step('SWAP', { sourceChain: 'arbitrum', destinationChain: 'arbitrum' })));
    expect(quoteOwnSwap.mock.calls.map((c) => c[0])).toEqual(['base', 'arbitrum']);
  });

  it('tells no route, an unreadable node and a chain without a contract apart', async () => {
    quoteOwnSwap.mockResolvedValueOnce(null);
    expect((await quoteOne(step('SWAP'))).error?.code).toBe('QUOTE_UNAVAILABLE');
    quoteOwnSwap.mockRejectedValueOnce(new Error('node down'));
    expect((await quoteOne(step('SWAP'))).error).toEqual({ code: 'PROVIDER_ERROR', message: 'node down' });
    vi.stubEnv('BAG_COMPOSER_ADDRESS_BASE_TESTNET', '');
    expect((await quoteOne(step('SWAP'))).error).toMatchObject({ code: 'PROVIDER_ERROR', message: expect.stringMatching(/not available on this network yet/) });
  });

  it('refuses a swap between two networks', async () => {
    expect((await quoteOne(step('SWAP', { destinationChain: 'arbitrum' as ChainId }))).error?.code).toBe('UNSUPPORTED_ROUTE');
    expect(quoteOwnSwap).not.toHaveBeenCalled();
  });

  it('cuts off a leg that never answers, as an outage and not a missing route', async () => {
    vi.useFakeTimers();
    quoteOwnSwap.mockReturnValue(new Promise(() => {}));
    const pending = quoteOne(step('SWAP'));
    await vi.advanceTimersByTimeAsync(PREVIEW_QUOTE_TIMEOUT_MS + 1);
    expect((await pending).error?.code).toBe('PROVIDER_ERROR');
  });
});
