import { AssetIdentity } from '@/types/basket-protocol';
import { PriceProvider, PriceUnavailableError } from '@/lib/domain/basket-protocol/pricing/provider';
import { toProtocolPrice } from '@/lib/domain/basket-protocol/pricing/price-precision';
import { formatNavValue, NAV_VALUE_DECIMALS } from '@/lib/domain/basket-protocol/nav/nav';
import { assetIdentityKey } from '@/lib/domain/basket-protocol/asset-identity';
import { CompiledExecution, ExpectedOutput, OutputQuoteBasis } from './types';
import { CandidateMetrics, ExecutionCandidate, ExecutionCandidateSet } from './candidate-types';

// -----------------------------------------------------------------------------
// lib/execution/candidate-metrics.ts
//
// Phase 1 checkpoints 3/4/4b — annotates the `ExecutionCandidate[]`
// `compileBagExecutionCandidates()` (compiler.ts) already produced with
// `CandidateMetrics` (candidate-types.ts). Deliberately a SEPARATE pass
// (spec item 4: no second simulation, no `simulateExecutionCandidates()`)
// — every number here comes from data a provider's `compile()` ALREADY
// returned; this module never makes another network/RPC call to a
// provider. The only I/O this file performs is `PriceProvider.getPrice()`
// (existing repository infrastructure — spec item 5: "Do not introduce a
// new price service").
//
// UNIFORM vs PROVIDER-SPECIFIC, kept deliberately separate:
//   - OUTPUT metrics are priced the SAME WAY for every provider — raw
//     amount × `getPriceProvider()`'s own price — but there are TWO of them,
//     because providers report two different things (see `ExpectedOutput`,
//     types.ts):
//       `quotedOutputUsd`            ← `quotedOutputRaw` (expected; basis
//                                      PROVIDER_QUOTE or SIMULATION)
//       `minimumGuaranteedOutputUsd` ← `minimumGuaranteedOutputRaw`
//                                      (enforced floor; null if any leg
//                                      has none)
//     They are never merged into one "output" figure: ranking an expected
//     output against an enforced floor would make the former look better by
//     roughly the slippage tolerance.
//   - `estimatedGasUsd`/`estimatedDurationSeconds` are null: neither provider
//     reports one.
//
// NO FABRICATED VALUES, anywhere in this file: every field is `null` when
// the underlying data isn't genuinely available — see each function's own
// comment for the specific "why null here" reasoning.
// -----------------------------------------------------------------------------

export interface AnnotateCandidateMetricsOptions {
  /** Every leg in the graph these candidates were compiled from shares one requested slippage tolerance in practice (a single deposit's per-leg `slippageBps` all come from the same `DEFAULT_COMPOSER_SLIPPAGE_BPS`/intent default — see plan.ts) — passed straight through for display (spec item 7), never used for ranking. */
  requestedSlippageBps: number;
  /** The SAME `PriceProvider` every other real-money path in this codebase uses (`getPriceProvider()`) — this module never constructs its own. */
  priceProvider: PriceProvider;
  /**
   * Synchronous decimals lookup for an `ExpectedOutput.asset`. Deliberately
   * sync, not another DB call: every asset a candidate can possibly target
   * is already one of the recipe's own `RecipeAsset[]` (which carries
   * `decimals`) or the purchase's input asset — both already fetched by
   * the caller (`purchase-execution.ts`/the new purchase-options service)
   * before candidates are even compiled. Returning `null` for an
   * unresolvable asset makes the output USD metrics `null` for any candidate
   * that needed it, rather than silently 0 or thrown.
   */
  resolveAssetDecimals: (asset: AssetIdentity) => number | null;
}

/**
 * Annotates every COMPILED candidate in `candidateSet` with real metrics,
 * leaving `metrics: null` on every FAILED one untouched (nothing to
 * measure — spec item 5's "correct decimals handling" / "no fabricated
 * zero values" applies just as much to "don't invent metrics for a
 * candidate that didn't compile" as it does to a missing price). Price
 * lookups are DEDUPED across every candidate + leg targeting the same
 * asset (a Composer and a Sequential candidate for the same graph very
 * often share every target asset) — one `getPrice()` call per distinct
 * asset, not one per leg.
 */
export async function annotateCandidateMetrics(
  candidateSet: ExecutionCandidateSet,
  options: AnnotateCandidateMetricsOptions
): Promise<ExecutionCandidateSet> {
  // Caches the in-flight PROMISE, not just the resolved value — every
  // candidate is annotated concurrently (`Promise.all` below), so two
  // candidates sharing an asset can both reach this function before either
  // resolution lands. Caching only a resolved value would race and still
  // fire two real `getPrice()` calls; caching the promise itself means the
  // second caller just awaits the first's in-flight request.
  const priceCache = new Map<string, Promise<string | null>>(); // assetIdentityKey -> AssetPrice.price, or null if unavailable
  const getCachedPrice = (asset: AssetIdentity): Promise<string | null> => {
    const key = assetIdentityKey(asset);
    const cached = priceCache.get(key);
    if (cached) return cached;
    const pending = options.priceProvider.getPrice(asset).then(
      (price) => price.price,
      (err) => {
        if (err instanceof PriceUnavailableError) return null;
        throw err; // A real infra failure, not "unpriced" — never swallowed into a silent null (same fail-closed convention as nav.ts).
      }
    );
    priceCache.set(key, pending);
    return pending;
  };

  const candidates = await Promise.all(
    candidateSet.candidates.map(async (candidate): Promise<ExecutionCandidate> => {
      if (candidate.compile.status !== 'COMPILED' || !candidate.compiled) return candidate;

      const outputs = candidate.compiled.expectedOutputs;
      const quotedOutputUsd = await computeOutputUsd(outputs, (o) => o.quotedOutputRaw, options.resolveAssetDecimals, getCachedPrice);
      const minimumGuaranteedOutputUsd = await computeOutputUsd(outputs, (o) => o.minimumGuaranteedOutputRaw, options.resolveAssetDecimals, getCachedPrice);
      const providerMetadata = extractProviderMetadata(candidate.compiled);

      const metrics: CandidateMetrics = {
        quotedOutputUsd,
        quotedOutputBasis: summarizeQuoteBasis(outputs),
        minimumGuaranteedOutputUsd,
        estimatedGasUsd: null,
        estimatedDurationSeconds: null,
        requestedSlippageBps: options.requestedSlippageBps,
        ...(providerMetadata ? { providerMetadata } : {}),
      };

      return { ...candidate, metrics };
    })
  );

  return { ...candidateSet, candidates };
}

/** One basis for the whole candidate, or `'MIXED'` when its legs disagree (such a candidate is never ranked on quoted output). */
function summarizeQuoteBasis(outputs: ExpectedOutput[]): OutputQuoteBasis | 'MIXED' {
  const bases = new Set(outputs.map((o) => o.quotedOutputBasis));
  return bases.size === 1 ? [...bases][0] : 'MIXED';
}

/**
 * Sums every leg's `pick(output)` raw amount × its asset's price, at
 * `NAV_VALUE_DECIMALS`-scaled bigint precision — the exact same
 * (quantityRaw, decimals, price) -> scaled-value formula
 * `lib/domain/basket-protocol/nav/nav.ts`'s `toNavValue()` uses for NAV,
 * reproduced here (rather than importing that module-private function)
 * so this file has no dependency on NAV's own error types
 * (`StalePriceError`, share-supply concerns) that don't apply to a
 * pre-execution estimate. `BigInt(raw)` is safe without a format check
 * here: metrics only ever run on a COMPILED candidate, and
 * `validateCandidateCompleteness()` (candidate-completeness.ts) already
 * guarantees every such candidate's quoted/guaranteed amounts are genuine
 * positive integer strings (or, for the guarantee, `null`).
 *
 * Returns `null` — never a partial sum — the instant ANY leg has no amount
 * for `pick` (e.g. no guaranteed floor), no resolvable decimals, or no
 * available price, so a total is never silently incomplete. An empty output
 * list is also `null` (nothing was measured), never a fabricated `0`.
 */
async function computeOutputUsd(
  outputs: ExpectedOutput[],
  pick: (output: ExpectedOutput) => string | null,
  resolveDecimals: (asset: AssetIdentity) => number | null,
  getPrice: (asset: AssetIdentity) => Promise<string | null>
): Promise<number | null> {
  if (outputs.length === 0) return null;
  let totalScaled = BigInt(0);
  for (const output of outputs) {
    const rawAmount = pick(output);
    if (rawAmount === null) return null;
    const decimals = resolveDecimals(output.asset);
    if (decimals === null) return null;
    const price = await getPrice(output.asset);
    if (price === null) return null;
    const priceScaled = toProtocolPrice(price, NAV_VALUE_DECIMALS);
    const raw = BigInt(rawAmount);
    totalScaled += (raw * priceScaled) / BigInt(10) ** BigInt(decimals);
  }
  // A single float conversion at the very end, for a DISPLAY estimate —
  // never fed back into further money math (same "protocol precision
  // internally, display precision at the boundary" split price-precision.ts
  // itself draws between toProtocolPrice/toDisplayPrice).
  return Number(formatNavValue(totalScaled, NAV_VALUE_DECIMALS));
}

/** What the composer reported about its own quote. Neither provider reports gas in dollars or a duration, so those stay null, never guessed. */
function extractProviderMetadata(compiled: CompiledExecution): Record<string, unknown> | undefined {
  const impact = compiled.providerMetadata?.priceImpact;
  return impact && typeof impact === 'object' ? { priceImpact: impact } : undefined;
}
