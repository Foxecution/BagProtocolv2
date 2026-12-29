import type { SupabaseClient } from '@supabase/supabase-js';
import type { PublicClient } from 'viem';
import type { ExecutionStep } from '@/types/basket-protocol';
import type { BagChain } from '@/lib/config/chains';
import { buildComposerPurchase, composerLegEnforcedMinOutputRaw, composerLegSimulatedOutputRaw } from '@/lib/blockchain/lifi-composer-adapter';
import { liFiExecutionAdapter } from '@/lib/blockchain/lifi-execution-adapter';
import { composerFallbackFrom } from '@/lib/blockchain/lifi-purchase-quote';
import { quoteWalletSweep, type SweepReceive } from '@/lib/server/wallet-holdings';
import { PartitionError, planPartitionLegs } from '@/packages/bag-sdk/src';
import { MAX_ACCEPTABLE_PRICE_IMPACT_BPS, PRICE_IMPACT_ACCEPT_BUFFER_BPS } from '@/types/purchase-intent';
import { ApiError, type ApiApproval } from './types';

// -----------------------------------------------------------------------------
// The only file of the partner API that knows how a trade is routed. It calls
// the same functions the BAG app trades with, so when those switch a chain to
// another engine the API switches with them. Everything it returns or throws is
// provider-neutral; provider messages go to the server log only.
// -----------------------------------------------------------------------------

/** The key the current engine needs on `chain`, or undefined when trading is not configured there. */
function engineKey(_chain: BagChain): string | undefined {
  return process.env.LIFI_API_KEY || undefined;
}

export interface EngineTransaction {
  to: string;
  data: string;
  value: string;
  chainId?: number;
}

export interface EngineBuy {
  transaction: EngineTransaction;
  approvals: ApiApproval[];
  priceImpactBps: number | null;
  /** In the order of the swap steps passed in. */
  amounts: { expectedOutRaw: string | null; minOutRaw: string }[];
}

const NOT_CONFIGURED = () => new ApiError('TEMPORARILY_UNAVAILABLE', 'Trading is not available on this network right now.');
const NO_ROUTE = () => new ApiError('NO_ROUTE', 'No route can make this trade right now. Try another amount or try again later.');

function impactLimit(acceptedBps: number | undefined): number | undefined {
  return acceptedBps === undefined ? undefined : Math.min(acceptedBps + PRICE_IMPACT_ACCEPT_BUFFER_BPS, MAX_ACCEPTABLE_PRICE_IMPACT_BPS);
}

function priceImpactError(impactBps: number | null, limitBps: number | null): ApiError {
  return new ApiError('PRICE_IMPACT_TOO_HIGH', 'This trade would move the price too much. Use a smaller amount, or show the impact to the user and send it back as acceptedPriceImpactBps.', {
    priceImpactBps: impactBps,
    limitBps,
    maxAcceptableBps: MAX_ACCEPTABLE_PRICE_IMPACT_BPS,
  });
}

/** Estimated output of each step, for display. Null amounts where a step has no price now. */
export async function estimateBuy(plan: Parameters<typeof liFiExecutionAdapter.quoteExecutionPlan>[0]) {
  const result = await liFiExecutionAdapter.quoteExecutionPlan(plan);
  return result.steps.map(({ step, quote }) => ({ step, expectedOutRaw: quote?.outputAmountRaw ?? null, minOutRaw: quote?.minOutputRaw ?? null }));
}

/** One transaction buying every swap step with the same pay token. */
export async function buildBuy(request: {
  chain: BagChain;
  payTokenAddress: string;
  steps: ExecutionStep[];
  account: string;
  slippageBps: number;
  acceptedPriceImpactBps?: number;
}): Promise<EngineBuy> {
  const apiKey = engineKey(request.chain);
  if (!apiKey) throw NOT_CONFIGURED();

  let planned: ReturnType<typeof planPartitionLegs>;
  try {
    planned = planPartitionLegs(request.steps.map((s) => ({ token: s.route.outputAsset.address, amountRaw: BigInt(s.route.inputAmountRaw) })));
  } catch (err) {
    if (err instanceof PartitionError) throw new ApiError('AMOUNT_NOT_ACCEPTED', 'This amount is too small to split between the assets of the basket.');
    throw err;
  }
  // The planner orders legs by lowercase address; the engine gets each address as the registry writes it.
  const stepOf = new Map(request.steps.map((s) => [s.route.outputAsset.address.toLowerCase(), s]));
  const maxPriceImpactBps = impactLimit(request.acceptedPriceImpactBps);

  let built: Awaited<ReturnType<typeof buildComposerPurchase>>;
  try {
    built = await buildComposerPurchase({
      chain: request.chain,
      inputTokenAddress: request.payTokenAddress,
      inputAmountRaw: planned.totalRaw.toString(),
      legs: planned.legs.map((l) => {
        const step = stepOf.get(l.token.toLowerCase())!;
        return { address: step.route.outputAsset.address, weightBps: l.legBps, symbol: step.targetSymbol };
      }),
      signerAddress: request.account,
      slippageBps: request.slippageBps,
      apiKey,
      ...(maxPriceImpactBps !== undefined ? { maxPriceImpactBps } : {}),
    });
  } catch (err) {
    const notice = composerFallbackFrom(err);
    if (notice.reason === 'PRICE_IMPACT') throw priceImpactError(notice.priceImpactBps, notice.maxPriceImpactBps);
    console.warn(`[partner-api] buy refused on ${request.chain}: ${notice.message}`);
    throw NO_ROUTE();
  }

  const byToken = new Map(
    planned.legs.map((l, i) => [l.token.toLowerCase(), { expectedOutRaw: composerLegSimulatedOutputRaw(built.outputs, i), minOutRaw: composerLegEnforcedMinOutputRaw(built.outputs, i) }])
  );
  const amounts = request.steps.map((s) => {
    const a = byToken.get(s.route.outputAsset.address.toLowerCase());
    // Never hand out a transaction whose worst case is unknown.
    if (!a?.minOutRaw || BigInt(a.minOutRaw) <= BigInt(0)) {
      console.error(`[partner-api] buy on ${request.chain} came back without a minimum output; refused.`);
      throw NO_ROUTE();
    }
    return { expectedOutRaw: a.expectedOutRaw, minOutRaw: a.minOutRaw };
  });
  return { transaction: built.transactionRequest, approvals: built.approvals, priceImpactBps: built.priceImpact?.impactBps ?? null, amounts };
}

/** One transaction selling several held tokens into the stablecoin or the native coin. */
export async function buildSell(request: {
  admin: SupabaseClient;
  client: PublicClient;
  chain: BagChain;
  account: string;
  tokens: { address: string; amountRaw: string }[];
  receive: SweepReceive;
  acceptedPriceImpactBps?: number;
}) {
  const apiKey = engineKey(request.chain);
  if (!apiKey) throw NOT_CONFIGURED();
  const result = await quoteWalletSweep(
    request.admin,
    request.client,
    request.account,
    { chain: request.chain, receive: request.receive, tokens: request.tokens, ...(request.acceptedPriceImpactBps !== undefined ? { acceptedPriceImpactBps: request.acceptedPriceImpactBps } : {}) },
    { apiKey },
    request.chain
  );
  if (!result.ok) {
    if (result.composerFallback?.reason === 'PRICE_IMPACT') throw priceImpactError(result.composerFallback.priceImpactBps, result.composerFallback.maxPriceImpactBps);
    if (result.status === 400) throw new ApiError('INVALID_REQUEST', result.error);
    console.warn(`[partner-api] sell refused on ${request.chain}: ${result.error}`);
    throw result.status === 503 ? NOT_CONFIGURED() : NO_ROUTE();
  }
  if (result.legs.length === 0 || result.legs.some((l) => !l.minOutRaw || BigInt(l.minOutRaw) <= BigInt(0))) {
    console.error(`[partner-api] sell on ${request.chain} came back without a minimum output; refused.`);
    throw NO_ROUTE();
  }
  return result;
}
