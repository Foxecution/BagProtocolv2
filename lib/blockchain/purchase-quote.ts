import { ChainId, ExecutionStep } from '@/types/basket-protocol';
import { ComposerFallbackNotice, PurchaseIntentStepRecord } from '@/types/purchase-intent';
import { PartitionError, planPartitionLegs } from '@/packages/bag-sdk/src';
import { BagComposerPriceImpactError } from '@/lib/bag-composer/errors';
import { buildComposerPurchase, ComposerIneligibleError, composerLegEnforcedMinOutputRaw, composerLegSimulatedOutputRaw, ComposerPurchaseLeg, isComposerEligible } from './composer';

// -----------------------------------------------------------------------------
// Turns a purchase's execution steps into the step records a PurchaseIntent
// stores, with the ONE transaction the wallet signs for all of them. Called when
// the intent is created, with the signed-in wallet's own address.
// -----------------------------------------------------------------------------

/** Slippage limit of a trade that sets none of its own: 1%. */
export const DEFAULT_COMPOSER_SLIPPAGE_BPS = 100;

export interface ComposerTransactionSummary {
  to: string;
  data: string;
  value: string;
  chainId: number;
  userProxy: string;
  /** ERC-20 approvals to send before this transaction (input token only). */
  approvals?: { token: string; spender: string; amountRaw: string }[];
}

export interface BuildPurchaseIntentStepsResult {
  steps: PurchaseIntentStepRecord[];
  /** True iff every SWAP step is in the transaction. */
  allSwapsQuoted: boolean;
  firstFailure: { failureCode: 'UNSUPPORTED_ROUTE' | 'PROVIDER_ERROR' | 'SLIPPAGE_EXCEEDED'; message: string } | null;
  /** What the wallet signs once; its hash is reported for every SWAP step. Null when nothing could be built, or nothing is swapped. */
  composerTransaction: ComposerTransactionSummary | null;
  /** Set when the route was refused. A price-impact refusal is shown to the buyer, who may accept it and retry. */
  composerFallback?: ComposerFallbackNotice | null;
}

/** Turns a refusal into a notice. Only PRICE_IMPACT can be accepted by the buyer. */
export function composerFallbackFrom(err: unknown): ComposerFallbackNotice {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BagComposerPriceImpactError) {
    return { reason: 'PRICE_IMPACT', message, priceImpactBps: err.impactBps, maxPriceImpactBps: err.maxImpactBps, inputUsd: null, outputUsd: null, kind: 'price_impact_exceeded' };
  }
  return { reason: 'UNAVAILABLE', message, priceImpactBps: null, maxPriceImpactBps: null, inputUsd: null, outputUsd: null, kind: null };
}

export interface ComposerAttemptOptions {
  slippageBps: number;
  /**
   * Decimals of each leg's output asset (from the recipe). A SWAP step without them is left out of the holdings
   * credit while shares are still minted, so a purchase with an unknown one is not built.
   */
  resolveOutputDecimals: (asset: ExecutionStep['route']['outputAsset']) => number | null;
  /** Set only after the buyer accepted a reported price impact. */
  maxPriceImpactBps?: number;
}

/** Null when these steps cannot be one purchase transaction at all; `composerFallback` when they can but were refused. */
async function tryBuildComposerSteps(
  steps: ExecutionStep[],
  walletAddress: string,
  inputDecimals: number,
  options: ComposerAttemptOptions
): Promise<BuildPurchaseIntentStepsResult | { composerFallback: ComposerFallbackNotice } | null> {
  const swapSteps = steps.filter((s) => s.action === 'SWAP');
  if (swapSteps.length === 0) return null;

  const outputDecimalsByStep = new Map<ExecutionStep, number>();
  for (const s of swapSteps) {
    const decimals = options.resolveOutputDecimals(s.route.outputAsset);
    if (decimals === null) return null;
    outputDecimalsByStep.set(s, decimals);
  }

  const inputAsset = swapSteps[0].route.inputAsset;
  const sameInputAsset = swapSteps.every(
    (s) => s.route.inputAsset.chain === inputAsset.chain && s.route.inputAsset.address === inputAsset.address
  );
  if (!sameInputAsset) return null;

  const chain = swapSteps[0].route.sourceChain;
  const sameChain = swapSteps.every((s) => s.route.sourceChain === chain && s.route.destinationChain === chain);
  if (!sameChain) return null;

  // Leg weights and order from the SDK's partition planner (packages/bag-sdk/src/partition.ts), fed the raw amounts
  // calculateDepositAllocation computed, so BAG and the SDK split a purchase identically. It cannot express a leg
  // under 1 bp.
  let partitioned: ReturnType<typeof planPartitionLegs>;
  try {
    partitioned = planPartitionLegs(swapSteps.map((s) => ({ token: s.route.outputAsset.address, amountRaw: BigInt(s.route.inputAmountRaw) })));
  } catch (err) {
    if (err instanceof PartitionError) return null;
    throw err;
  }
  const totalInputRaw = partitioned.totalRaw;
  const stepByToken = new Map(swapSteps.map((s) => [s.route.outputAsset.address.toLowerCase(), s]));
  // Composer leg i (`swap_<i>`) is orderedSteps[i].
  const orderedSteps = partitioned.legs.map((l) => stepByToken.get(l.token)!);
  const legs: ComposerPurchaseLeg[] = partitioned.legs.map((l, i) => ({ address: orderedSteps[i].route.outputAsset.address, weightBps: l.legBps, symbol: orderedSteps[i].targetSymbol }));

  if (!isComposerEligible(chain as ChainId, legs)) return null;

  let composerResult;
  try {
    composerResult = await buildComposerPurchase({
      chain: chain as ChainId,
      inputTokenAddress: inputAsset.address,
      inputAmountRaw: totalInputRaw.toString(),
      legs,
      signerAddress: walletAddress,
      slippageBps: options.slippageBps,
      ...(options.maxPriceImpactBps !== undefined ? { maxPriceImpactBps: options.maxPriceImpactBps } : {}),
    });
  } catch (err) {
    if (err instanceof ComposerIneligibleError) return null;
    const notice = composerFallbackFrom(err);
    console.warn(`[composer] purchase refused: ${notice.message}`);
    return { composerFallback: notice };
  }

  const stepRecords: PurchaseIntentStepRecord[] = steps.map((step, stepIndex) => {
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

    const legIndex = orderedSteps.indexOf(step);
    const simulatedOut = composerLegSimulatedOutputRaw(composerResult.outputs, legIndex);

    return {
      stepIndex,
      action: 'SWAP',
      targetSymbol: step.targetSymbol,
      inputAsset: step.route.inputAsset,
      outputAsset: step.route.outputAsset,
      sourceChain: step.route.sourceChain,
      destinationChain: step.route.destinationChain,
      inputAmountRaw: step.route.inputAmountRaw,
      targetValueRaw: step.route.targetValueRaw,
      // Quoted, not guaranteed; replaced by what arrived once the transaction is verified.
      outputAmountRaw: simulatedOut,
      outputDecimals: outputDecimalsByStep.get(step) ?? null,
      // BAG's own floor stays unset; the swap's on-chain floor is the
      // provider's (see composerLegEnforcedMinOutputRaw) and is recorded
      // separately, never used for verification.
      minOutputRaw: null,
      providerEnforcedMinOutputRaw: composerLegEnforcedMinOutputRaw(composerResult.outputs, legIndex),
      route: null,
      status: 'PENDING',
      approvalTxHash: null,
      txHash: null,
      providerSubstatus: null,
      failureCode: null,
    };
  });

  return {
    steps: stepRecords,
    allSwapsQuoted: true,
    firstFailure: null,
    composerTransaction: {
      to: composerResult.transactionRequest.to,
      data: composerResult.transactionRequest.data,
      value: composerResult.transactionRequest.value,
      chainId: composerResult.transactionRequest.chainId,
      userProxy: composerResult.userProxy,
      approvals: composerResult.approvals,
    },
  };
}

function unbuiltStep(step: ExecutionStep, stepIndex: number, inputDecimals: number, failureCode: 'UNSUPPORTED_ROUTE' | 'PROVIDER_ERROR'): PurchaseIntentStepRecord {
  const keep = step.action === 'KEEP';
  return {
    stepIndex,
    action: step.action,
    targetSymbol: step.targetSymbol,
    inputAsset: step.route.inputAsset,
    outputAsset: step.route.outputAsset,
    sourceChain: step.route.sourceChain,
    destinationChain: step.route.destinationChain,
    inputAmountRaw: step.route.inputAmountRaw,
    targetValueRaw: step.route.targetValueRaw,
    outputAmountRaw: null,
    // A KEEP step's output is its input, so it has that asset's decimals.
    outputDecimals: keep ? inputDecimals : null,
    minOutputRaw: null,
    route: null,
    status: keep ? 'NOT_NEEDED' : 'FAILED',
    approvalTxHash: null,
    txHash: null,
    providerSubstatus: null,
    failureCode: keep ? null : failureCode,
  };
}

/** Step records without a transaction: nothing needed for a step that swaps nothing, failed for every one that does. */
export function unbuiltSteps(steps: ExecutionStep[], inputDecimals: number, failureCode: 'UNSUPPORTED_ROUTE' | 'PROVIDER_ERROR', message: string): BuildPurchaseIntentStepsResult {
  const swaps = steps.some((s) => s.action === 'SWAP');
  return {
    steps: steps.map((step, i) => unbuiltStep(step, i, inputDecimals, failureCode)),
    allSwapsQuoted: !swaps,
    firstFailure: swaps ? { failureCode, message } : null,
    composerTransaction: null,
  };
}

/** Never throws for a route problem: it comes back as `firstFailure` or `composerFallback`. */
export async function buildPurchaseIntentSteps(
  steps: ExecutionStep[],
  walletAddress: string,
  /** Decimals of the one asset every KEEP step holds. */
  inputDecimals: number,
  options: ComposerAttemptOptions
): Promise<BuildPurchaseIntentStepsResult> {
  const attempt = await tryBuildComposerSteps(steps, walletAddress, inputDecimals, options);
  if (attempt && 'steps' in attempt) return attempt;
  if (attempt) {
    const notice = attempt.composerFallback;
    return {
      steps: [],
      allSwapsQuoted: false,
      firstFailure: { failureCode: notice.reason === 'PRICE_IMPACT' ? 'SLIPPAGE_EXCEEDED' : 'PROVIDER_ERROR', message: notice.message },
      composerTransaction: null,
      composerFallback: notice,
    };
  }
  return unbuiltSteps(steps, inputDecimals, 'UNSUPPORTED_ROUTE', 'This purchase cannot be made in one transaction on this network right now.');
}
