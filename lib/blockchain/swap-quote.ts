import { AssetIdentity, ChainId, ExecutionPlan } from '@/types/basket-protocol';
import {
  ExecutionAdapter,
  ExecutionQuoteError,
  ExecutionResult,
  ExecutionStepQuote,
  ExecutionStepResult,
} from './execution-adapter';
import { quoteOwnSwap } from '@/lib/bag-composer/compose';
import { ownComposerAddress } from '@/lib/bag-composer/config';

// -----------------------------------------------------------------------------
// Live quotes for previews, from BAG's own route search (lib/bag-composer/), read
// straight from the pools. Needs no wallet and never signs or sends anything.
// -----------------------------------------------------------------------------

export async function quoteSwapStep(
  inputAsset: AssetIdentity,
  outputAsset: AssetIdentity,
  sourceChain: ChainId,
  destinationChain: ChainId,
  inputAmountRaw: string,
  slippageBps: number | undefined
): Promise<{ quote: ExecutionStepQuote | null; error: ExecutionQuoteError | null }> {
  const failed = (code: ExecutionQuoteError['code'], message: string) => ({ quote: null, error: { code, message } });
  if (sourceChain !== destinationChain) return failed('UNSUPPORTED_ROUTE', 'Swaps between networks are not available here.');
  try {
    // Not a dead route: nothing can be said about a token's pools until the chain has its contract.
    if (!ownComposerAddress(sourceChain)) return failed('PROVIDER_ERROR', 'Trading is not available on this network yet.');
    const q = await quoteOwnSwap(sourceChain, inputAsset.address, outputAsset.address, inputAmountRaw);
    if (!q) return failed('QUOTE_UNAVAILABLE', 'No route is currently available for this swap.');
    return {
      quote: {
        provider: 'bag',
        outputAmountRaw: q.amountOut.toString(),
        outputDecimals: q.outputDecimals,
        slippageBps: slippageBps ?? 0,
        protocolFeeRaw: '0',
        executionFeeRaw: '0',
        minOutputRaw: ((q.amountOut * BigInt(10000 - (slippageBps ?? 0))) / BigInt(10000)).toString(),
        route: q.route,
        priceImpact: q.costBps / 10000,
        gasCostRaw: null,
        gasCostAsset: null,
        timestamp: new Date().toISOString(),
      },
      error: null,
    };
  } catch (err) {
    return failed('PROVIDER_ERROR', err instanceof Error ? err.message : 'The network could not be read.');
  }
}

/** Per-leg cap for preview quotes (quoteExecutionPlan). */
export const PREVIEW_QUOTE_TIMEOUT_MS = 8_000;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const bagExecutionAdapter: ExecutionAdapter = {
  name: 'bag',
  isLive: true,

  async quoteExecutionPlan(plan: ExecutionPlan): Promise<ExecutionResult> {
    const steps: ExecutionStepResult[] = await Promise.all(
      plan.steps.map(async (step): Promise<ExecutionStepResult> => {
        // KEEP steps are never swapped, so there is nothing to quote.
        if (step.action === 'KEEP') {
          return { step, quote: null, error: null };
        }

        // One slow leg must not hold the whole preview hostage: past the
        // timeout it reports a PROVIDER_ERROR (never NO_ROUTE), like any
        // other transient failure.
        const { quote, error } = await withTimeout(
          quoteSwapStep(
            step.route.inputAsset,
            step.route.outputAsset,
            step.route.sourceChain,
            step.route.destinationChain,
            step.route.inputAmountRaw,
            step.route.slippageBps
          ),
          PREVIEW_QUOTE_TIMEOUT_MS,
          { quote: null, error: { code: 'PROVIDER_ERROR', message: 'Getting a quote took too long. Try again.' } }
        );
        return { step, quote, error };
      })
    );

    return {
      bagId: plan.bagId,
      inputAsset: plan.inputAsset,
      inputAmountRaw: plan.inputAmountRaw,
      steps,
      unallocatedRaw: plan.unallocatedRaw,
    };
  },
};
