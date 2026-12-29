import { AssetIdentity, ExecutionPlan } from '@/types/basket-protocol';
import { PurchaseIntentStepRecord } from '@/types/purchase-intent';
import { ComposerTransactionSummary } from '@/lib/blockchain/purchase-quote';
import { CompiledExecution } from './types';
import { BAG_COMPOSER_PROVIDER_ID } from './providers/composer-provider';
import { BAG_ROUTER_PROVIDER_ID } from './providers/bag-router-provider';

// -----------------------------------------------------------------------------
// Turns a provider's CompiledExecution into the step records and transaction a
// PurchaseIntent stores, so lib/server/purchase-execution.ts never needs to know
// which provider ran.
//
// It branches on `providerId`, never on `mode`: both providers are SINGLE_TX, but
// a BAG Router minimum is BAG's own floor and a composer one is not.
//
// EVERY provider's SWAP step must carry a real `outputDecimals`: the
// accounting RPC only credits holdings for steps that have one, while it
// mints the intent's shares regardless — a null there means shares with no
// backing assets on the books. Composer steps resolve it the same way the
// BAG Router branch does, and fail the leg rather than persist a null.
//
// Deliberately built from the ORIGINAL `ExecutionPlan` (not just the
// `BagExecutionGraph`) — a `BagExecutionGraph` only carries SWAP legs
// (`plan.ts`'s `buildBagExecutionGraph()` skips `KEEP` steps entirely), but
// a `PurchaseIntent.steps` array needs a full row for every allocation,
// `KEEP` included. This function re-walks `plan.steps` in original order
// and reattaches each `SWAP` step's compiled result by position — the same
// `leg_<N>` id scheme `buildBagExecutionGraph()` assigns (Nth SWAP step,
// zero-indexed) is recomputed here rather than imported, since the two
// functions necessarily agree on it by construction (same filter, same
// order, over the same `plan.steps`). `ExecutionPlan.inputAsset`/
// `inputAmountRaw` are also what `bagRouterTransaction`'s `inputToken`/
// `inputAmountRaw` (the client's ERC-20 approval target/floor) are read
// from — the BAG Router pulls exactly this asset/amount via `transferFrom`.
// -----------------------------------------------------------------------------

export interface CompiledExecutionToStepsResult {
  steps: PurchaseIntentStepRecord[];
  /** True iff every SWAP step has a real result. */
  allSwapsQuoted: boolean;
  firstFailure: { failureCode: 'UNSUPPORTED_ROUTE' | 'PROVIDER_ERROR'; message: string } | null;
  composerTransaction: ComposerTransactionSummary | null;
  bagRouterTransaction: {
    to: string;
    data: string;
    value: string;
    chainId: number;
    inputToken: string;
    inputAmountRaw: string;
    bagOnChainId: string;
  } | null;
}

export function compiledExecutionToPurchaseIntentSteps(
  plan: ExecutionPlan,
  compiled: CompiledExecution,
  /** A KEEP step's outputDecimals is always the (single) input asset's own decimals — same convention/reasoning as `buildPurchaseIntentSteps()`'s own `inputDecimals` parameter. */
  inputDecimals: number,
  /**
   * Resolves a target asset's decimals for a BAG Router or Composer leg —
   * REQUIRED because neither provider's step may persist a `null`
   * `outputDecimals` (see this file's own doc). Returning `null` from this
   * resolver is treated as a genuine failure for that leg — never silently
   * defaulted — since accounting cannot credit a decimals-less amount.
   */
  resolveOutputDecimals: (asset: AssetIdentity) => number | null
): CompiledExecutionToStepsResult {
  const providerId = compiled.providerId;
  const isComposer = providerId === BAG_COMPOSER_PROVIDER_ID;
  const isBagRouter = providerId === BAG_ROUTER_PROVIDER_ID;
  const expectedByLegId = new Map(compiled.expectedOutputs.map((o) => [o.legId, o]));

  let swapIndex = 0;
  let firstFailure: { failureCode: 'UNSUPPORTED_ROUTE' | 'PROVIDER_ERROR'; message: string } | null = null;

  const steps: PurchaseIntentStepRecord[] = plan.steps.map((step, stepIndex) => {
    if (step.action === 'KEEP') {
      return {
        stepIndex,
        action: 'KEEP',
        targetSymbol: step.targetSymbol,
        inputAsset: step.route.inputAsset,
        outputAsset: step.route.outputAsset,
        sourceChain: step.route.sourceChain,
        destinationChain: step.route.destinationChain,
        inputAmountRaw: step.route.inputAmountRaw,
        targetValueRaw: step.route.targetValueRaw,
        outputAmountRaw: null,
        outputDecimals: inputDecimals,
        minOutputRaw: null,
        route: null,
        status: 'NOT_NEEDED',
        approvalTxHash: null,
        txHash: null,
        providerSubstatus: null,
        failureCode: null,
      };
    }

    const legId = `leg_${swapIndex}`;
    swapIndex += 1;
    const base = {
      stepIndex,
      action: 'SWAP' as const,
      targetSymbol: step.targetSymbol,
      inputAsset: step.route.inputAsset,
      outputAsset: step.route.outputAsset,
      sourceChain: step.route.sourceChain,
      destinationChain: step.route.destinationChain,
      inputAmountRaw: step.route.inputAmountRaw,
      targetValueRaw: step.route.targetValueRaw,
      approvalTxHash: null,
      txHash: null,
      providerSubstatus: null,
      // Only a composer step sets this (below).
      providerEnforcedMinOutputRaw: null,
    };

    if (isComposer) {
      const expected = expectedByLegId.get(legId);
      if (!expected) {
        // Should not happen for a `mode: 'SINGLE_TX'` result the Composer
        // provider itself produced (every leg gets an entry) — handled
        // rather than assumed away, since this bridge must never silently
        // fabricate a PENDING step it has no data for.
        const failure = { failureCode: 'PROVIDER_ERROR' as const, message: `Composer result had no output for leg "${legId}".` };
        firstFailure = firstFailure ?? failure;
        return {
          ...base,
          outputAmountRaw: null,
          outputDecimals: null,
          minOutputRaw: null,
          route: null,
          status: 'FAILED' as const,
          failureCode: failure.failureCode,
        };
      }
      const composerOutputDecimals = resolveOutputDecimals(step.route.outputAsset);
      if (composerOutputDecimals === null) {
        const failure = {
          failureCode: 'PROVIDER_ERROR' as const,
          message: `Could not resolve decimals for Composer leg "${legId}" output ${step.route.outputAsset.chain}:${step.route.outputAsset.address}.`,
        };
        firstFailure = firstFailure ?? failure;
        return {
          ...base,
          outputAmountRaw: null,
          outputDecimals: null,
          minOutputRaw: null,
          route: null,
          status: 'FAILED' as const,
          failureCode: failure.failureCode,
        };
      }
      return {
        ...base,
        // The quoted output; replaced by what arrived once verified. The contract's minimum is recorded as
        // `providerEnforcedMinOutputRaw`, never as BAG's own `minOutputRaw`.
        outputAmountRaw: expected.quotedOutputRaw,
        outputDecimals: composerOutputDecimals,
        minOutputRaw: null,
        providerEnforcedMinOutputRaw: expected.providerEnforcedMinOutputRaw ?? null,
        route: null,
        status: 'PENDING' as const,
        failureCode: null,
      };
    }

    if (isBagRouter) {
      const expected = expectedByLegId.get(legId);
      if (!expected) {
        // Should not happen — `bag-router-provider.ts`'s `compile()`
        // always emits one `ExpectedOutput` per graph leg — handled rather
        // than assumed away, same reasoning as Composer's identical guard
        // above.
        const failure = { failureCode: 'PROVIDER_ERROR' as const, message: `BAG Router result had no output for leg "${legId}".` };
        firstFailure = firstFailure ?? failure;
        return {
          ...base,
          outputAmountRaw: null,
          outputDecimals: null,
          minOutputRaw: null,
          route: null,
          status: 'FAILED' as const,
          failureCode: failure.failureCode,
        };
      }
      const outputDecimals = resolveOutputDecimals(step.route.outputAsset);
      if (outputDecimals === null) {
        // Never fabricate/default a decimals value — a registry-validated
        // graph should always resolve this, so hitting it is a real bug,
        // surfaced as an ordinary provider failure rather than silently
        // persisting a step accounting can never credit (item 5).
        const failure = {
          failureCode: 'PROVIDER_ERROR' as const,
          message: `Could not resolve output decimals for asset ${step.route.outputAsset.address} on leg "${legId}".`,
        };
        firstFailure = firstFailure ?? failure;
        return {
          ...base,
          outputAmountRaw: null,
          outputDecimals: null,
          minOutputRaw: null,
          route: null,
          status: 'FAILED' as const,
          failureCode: failure.failureCode,
        };
      }
      return {
        ...base,
        // The BAG Router contract ENFORCES this minimum on-chain, on the
        // router's own received balance (`InsufficientOutput` revert —
        // contracts/BagExecutionRouter.sol) — BAG's own floor, so, unlike a
        // Composer step (whose only on-chain floor is the provider's, at the
        // swap boundary), `minOutputRaw` and `outputDecimals` are real here,
        // never `null`. `outputAmountRaw` starts as the same quoted
        // minimum and is overwritten with the ACTUAL on-chain-received
        // amount once `verifyExecution()`/`trackBagRouterTransaction()`
        // confirms it (lib/blockchain/bag-router-status.ts) — same
        // "estimate until verified" convention the sequential path already
        // uses for `legResult.outputAmountRaw`.
        // Kept at the GUARANTEED floor (not the quote): accounting may fall back to this
        // pre-verification figure (purchase-execution.ts), so it must never over-state.
        outputAmountRaw: expected.minimumGuaranteedOutputRaw,
        outputDecimals,
        minOutputRaw: expected.minimumGuaranteedOutputRaw,
        route: null,
        status: 'PENDING' as const,
        failureCode: null,
      };
    }

    const failure = { failureCode: 'PROVIDER_ERROR' as const, message: `No result for leg "${legId}" from provider "${providerId}".` };
    firstFailure = firstFailure ?? failure;
    return { ...base, outputAmountRaw: null, outputDecimals: null, minOutputRaw: null, route: null, status: 'FAILED' as const, failureCode: failure.failureCode };
  });

  const composerTransaction: ComposerTransactionSummary | null = isComposer
    ? {
        to: compiled.transactions[0]?.to ?? '',
        data: compiled.transactions[0]?.data ?? '',
        value: compiled.transactions[0]?.value ?? '0',
        chainId: compiled.chainId,
        userProxy: (compiled.providerMetadata?.userProxy as string | undefined) ?? '',
        approvals: (compiled.providerMetadata?.approvals as ComposerTransactionSummary['approvals']) ?? [],
      }
    : null;

  const bagRouterTransaction = isBagRouter
    ? {
        to: compiled.transactions[0]?.to ?? '',
        data: compiled.transactions[0]?.data ?? '',
        value: compiled.transactions[0]?.value ?? '0',
        chainId: compiled.chainId,
        inputToken: plan.inputAsset.address,
        inputAmountRaw: plan.inputAmountRaw,
        bagOnChainId:
          ((compiled.providerMetadata?.signedPlan as { bagId?: string } | undefined)?.bagId as string | undefined) ?? '',
      }
    : null;

  return {
    steps,
    allSwapsQuoted: firstFailure === null,
    firstFailure,
    composerTransaction,
    bagRouterTransaction,
  };
}

