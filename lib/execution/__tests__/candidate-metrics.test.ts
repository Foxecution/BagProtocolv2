import { describe, expect, it } from 'vitest';
import { AssetIdentity, AssetPrice } from '@/types/basket-protocol';
import { PriceProvider, PriceUnavailableError } from '@/lib/domain/basket-protocol/pricing/provider';
import { MockPriceProvider } from '@/lib/domain/basket-protocol/pricing/mock-provider';
import { annotateCandidateMetrics } from '../candidate-metrics';
import { ExecutionCandidate, ExecutionCandidateSet } from '../candidate-types';
import { CompiledExecution } from '../types';
import { BAG_ROUTER_PROVIDER_ID } from '../providers/bag-router-provider';

// -----------------------------------------------------------------------------
// Checkpoint 3/4/4b — candidate-metrics.ts. Section B of the spec's test
// list: quotedOutputUsd calculation, decimals handling, price-provider
// failure behavior, gas/duration staying null when genuinely unavailable,
// no fabricated zero values.
// -----------------------------------------------------------------------------

const ASSET_A: AssetIdentity = { chain: 'base', address: '0xTargetA' };
const ASSET_B: AssetIdentity = { chain: 'base', address: '0xTargetB' };

/** A provider quote whose guaranteed floor equals the quote (keeps these pricing tests about pricing; semantics have their own file). */
const quoteWithFloor = (raw: string) => ({ quotedOutputRaw: raw, quotedOutputBasis: 'PROVIDER_QUOTE' as const, minimumGuaranteedOutputRaw: raw });
const simulated = (raw: string) => ({ quotedOutputRaw: raw, quotedOutputBasis: 'SIMULATION' as const, minimumGuaranteedOutputRaw: null });

function decimalsFor(map: Record<string, number>) {
  return (asset: AssetIdentity): number | null => map[asset.address] ?? null;
}

function makeCompiled(overrides: Partial<CompiledExecution> = {}): CompiledExecution {
  return {
    mode: 'MULTI_TX',
    chainId: 84532,
    transactions: [],
    expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') }],
    providerId: 'quoting-provider',
    executionPlanHash: 'hash-1',
    ...overrides,
  };
}

function makeCandidateSet(candidates: ExecutionCandidate[]): ExecutionCandidateSet {
  return { candidates, executionPlanHash: 'hash-1', compiledAt: Date.now() };
}

function compiledCandidate(providerId: string, compiled: CompiledExecution): ExecutionCandidate {
  return {
    id: providerId,
    providerId,
    compile: { status: 'COMPILED' },
    executionMode: compiled.mode,
    compiled,
    metrics: null,
    executionPlanHash: compiled.executionPlanHash,
    compiledAt: Date.now(),
  };
}

function failedCandidate(providerId: string): ExecutionCandidate {
  return {
    id: providerId,
    providerId,
    compile: { status: 'FAILED', failureReason: { kind: 'PROVIDER_ERROR', message: 'boom' } },
    executionMode: null,
    metrics: null,
    executionPlanHash: 'hash-1',
    compiledAt: Date.now(),
  };
}

describe('annotateCandidateMetrics — quotedOutputUsd', () => {
  it('computes the USD value from quotedOutputRaw × price, honoring decimals', async () => {
    const priceProvider = new MockPriceProvider();
    priceProvider.setPrice(ASSET_A, '2.00'); // $2.00 per whole unit
    const compiled = makeCompiled({ expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') }] }); // 1,000,000 raw / 10^6 decimals = 1.0 units
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBe(2);
  });

  it('sums across every leg for a multi-leg candidate', async () => {
    const priceProvider = new MockPriceProvider();
    priceProvider.setPrice(ASSET_A, '2.00');
    priceProvider.setPrice(ASSET_B, '5.00');
    const compiled = makeCompiled({
      expectedOutputs: [
        { legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') }, // 1.0 * $2 = $2
        { legId: 'leg_1', asset: ASSET_B, ...quoteWithFloor('2000000') }, // 2.0 * $5 = $10
      ],
    });
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6, '0xTargetB': 6 }),
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBe(12);
  });

  it('handles a non-6 decimals asset correctly (e.g. 18-decimal ERC-20)', async () => {
    const priceProvider = new MockPriceProvider();
    priceProvider.setPrice(ASSET_A, '3000.00');
    const compiled = makeCompiled({ expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('500000000000000000') }] }); // 0.5 * 10^18
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 18 }),
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBe(1500);
  });

  it('is null (never a partial sum) when one leg\'s asset has no resolvable decimals', async () => {
    const priceProvider = new MockPriceProvider();
    const compiled = makeCompiled({
      expectedOutputs: [
        { legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') },
        { legId: 'leg_1', asset: ASSET_B, ...quoteWithFloor('1000000') },
      ],
    });
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }), // ASSET_B unresolvable
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBeNull();
  });

  it('is null (never a partial sum, never a fabricated 0) when the price provider cannot price one leg', async () => {
    const flaky: PriceProvider = {
      async getPrice(asset: AssetIdentity): Promise<AssetPrice> {
        if (asset.address === '0xTargetB') throw new PriceUnavailableError(asset);
        return { asset, price: '2.00', quoteCurrency: 'USD', timestamp: new Date().toISOString(), source: 'test' };
      },
    };
    const compiled = makeCompiled({
      expectedOutputs: [
        { legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') },
        { legId: 'leg_1', asset: ASSET_B, ...quoteWithFloor('1000000') },
      ],
    });
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: flaky,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6, '0xTargetB': 6 }),
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBeNull();
  });

  it('propagates a genuine (non-PriceUnavailableError) price-provider error rather than swallowing it into null', async () => {
    const broken: PriceProvider = {
      async getPrice(): Promise<AssetPrice> {
        throw new Error('network down');
      },
    };
    const compiled = makeCompiled();
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiled)]);

    await expect(
      annotateCandidateMetrics(set, {
        requestedSlippageBps: 100,
        priceProvider: broken,
        resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
      })
    ).rejects.toThrow('network down');
  });

  it('dedupes getPrice() calls across candidates/legs sharing the same asset', async () => {
    let callCount = 0;
    const counting: PriceProvider = {
      async getPrice(asset: AssetIdentity): Promise<AssetPrice> {
        callCount++;
        return { asset, price: '2.00', quoteCurrency: 'USD', timestamp: new Date().toISOString(), source: 'test' };
      },
    };
    const compiledA = makeCompiled({ providerId: 'quoting-provider', expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') }] });
    const compiledB = makeCompiled({ providerId: 'bag-composer', expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...simulated('2000000') }] });
    const set = makeCandidateSet([compiledCandidate('quoting-provider', compiledA), compiledCandidate('bag-composer', compiledB)]);

    await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: counting,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    expect(callCount).toBe(1);
  });

  it('leaves metrics null for a FAILED candidate — no metrics annotation runs on it', async () => {
    const set = makeCandidateSet([failedCandidate('quoting-provider')]);
    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: new MockPriceProvider(),
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });
    expect(result.candidates[0].metrics).toBeNull();
  });

  it('passes requestedSlippageBps straight through, unchanged, for display only', async () => {
    const set = makeCandidateSet([compiledCandidate('quoting-provider', makeCompiled())]);
    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 250,
      priceProvider: new MockPriceProvider(),
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });
    expect(result.candidates[0].metrics?.requestedSlippageBps).toBe(250);
  });
});

describe('annotateCandidateMetrics — BAG Composer metadata passthrough', () => {
  it('surfaces only the price impact in providerMetadata, and never fills estimatedGasUsd/estimatedDurationSeconds from them', async () => {
    const compiled = makeCompiled({
      providerId: 'bag-composer',
      mode: 'SINGLE_TX',
      providerMetadata: {
        userProxy: '0xProxy',
        priceImpact: { inputValueUsd: 1000, outputValueUsd: 998, impactBps: 20 },
      },
    });
    const set = makeCandidateSet([compiledCandidate('bag-composer', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: new MockPriceProvider(),
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    const metrics = result.candidates[0].metrics!;
    expect(metrics.estimatedGasUsd).toBeNull();
    expect(metrics.estimatedDurationSeconds).toBeNull();
    expect(metrics.providerMetadata).toEqual({
      priceImpact: { inputValueUsd: 1000, outputValueUsd: 998, impactBps: 20 },
    });
  });

  it('omits providerMetadata entirely when the compile response had none of these fields', async () => {
    const compiled = makeCompiled({ providerId: 'bag-composer', mode: 'SINGLE_TX', providerMetadata: { userProxy: '0xProxy', legQuotes: {} } });
    const set = makeCandidateSet([compiledCandidate('bag-composer', compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: new MockPriceProvider(),
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    expect(result.candidates[0].metrics?.providerMetadata).toBeUndefined();
  });
});

describe('annotateCandidateMetrics — BAG Router (no compile-time gas/duration data)', () => {
  it('estimatedGasUsd and estimatedDurationSeconds stay null for bag-router — never fabricated from the simulation return value', async () => {
    const compiled = makeCompiled({ providerId: BAG_ROUTER_PROVIDER_ID, mode: 'SINGLE_TX', providerMetadata: { routerAddress: '0xRouter' } });
    const set = makeCandidateSet([compiledCandidate(BAG_ROUTER_PROVIDER_ID, compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider: new MockPriceProvider(),
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    const metrics = result.candidates[0].metrics!;
    expect(metrics.estimatedGasUsd).toBeNull();
    expect(metrics.estimatedDurationSeconds).toBeNull();
  });

  it('still computes quotedOutputUsd for bag-router — the universal metric is provider-independent', async () => {
    const priceProvider = new MockPriceProvider();
    priceProvider.setPrice(ASSET_A, '4.00');
    const compiled = makeCompiled({
      providerId: BAG_ROUTER_PROVIDER_ID,
      mode: 'SINGLE_TX',
      expectedOutputs: [{ legId: 'leg_0', asset: ASSET_A, ...quoteWithFloor('1000000') }],
    });
    const set = makeCandidateSet([compiledCandidate(BAG_ROUTER_PROVIDER_ID, compiled)]);

    const result = await annotateCandidateMetrics(set, {
      requestedSlippageBps: 100,
      priceProvider,
      resolveAssetDecimals: decimalsFor({ '0xTargetA': 6 }),
    });

    expect(result.candidates[0].metrics?.quotedOutputUsd).toBe(4);
  });
});
