import { ChainId } from '@/types/basket-protocol';
import {
  buildComposerPurchase,
  ComposerPurchaseLeg,
  composerLegEnforcedMinOutputRaw,
  composerLegSimulatedOutputRaw,
  isComposerEligible,
} from '@/lib/blockchain/composer';
import { composerFallbackFrom } from '@/lib/blockchain/purchase-quote';
import { BagExecutionError } from '../errors';
import { BagExecutionGraph, BagExecutionIntent, CompiledExecution, ExpectedOutput } from '../types';
import { BagExecutionProvider, ProviderCapabilities } from './types';
import { PartitionError, planPartitionLegs } from '@/packages/bag-sdk/src';

// -----------------------------------------------------------------------------
// BAG's own composer (lib/blockchain/composer.ts) behind the BagExecutionProvider
// interface: one input into N tokens on one chain, in one transaction.
// -----------------------------------------------------------------------------

export const BAG_COMPOSER_PROVIDER_ID = 'bag-composer';

const CAPABILITIES: ProviderCapabilities = {
  sameChain: true,
  crossChain: false,
  multiAsset: true,
  singleTransaction: true,
  requiresApproval: true, // the exact input amount, when the allowance is short
  requiresMultipleSignatures: false,
  nativeAsset: true, // ETH travels as the transaction value
  erc20: true,
  atomic: true,
  supportsRecipient: false, // it always pays the signer
  supportsPermit: false,
  supportsComposer: true,
};

export interface ComposerProviderConfig {
  /** Set only after the buyer accepted a reported impact. */
  maxPriceImpactBps?: number;
}

export class ComposerProvider implements BagExecutionProvider {
  constructor(private readonly config: ComposerProviderConfig = {}) {}

  identify(): string {
    return BAG_COMPOSER_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return CAPABILITIES;
  }

  supports(_intent: BagExecutionIntent, graph: BagExecutionGraph): boolean {
    if (graph.legs.length === 0) return false;
    // One partition fan-out needs exactly one shared input asset.
    const firstInput = graph.legs[0].sourceAsset;
    const sameInput = graph.legs.every(
      (leg) => leg.sourceAsset.chain === firstInput.chain && leg.sourceAsset.address === firstInput.address
    );
    if (!sameInput) return false;
    const planned = toComposerLegs(graph);
    return planned !== null && isComposerEligible(graph.chainId, planned.legs);
  }

  async compile(_intent: BagExecutionIntent, graph: BagExecutionGraph): Promise<CompiledExecution> {
    const planned = toComposerLegs(graph);
    if (!planned) throw new Error('A leg is below 1 bp of the purchase; one Composer partition cannot express it.');
    const { legs, legIndexOf } = planned;
    const inputAsset = graph.legs[0].sourceAsset;
    // One Composer flow takes one slippage value; a graph whose legs differ is refused, never flattened to legs[0].
    const uniformSlippageBps = graph.legs[0].slippageBps;
    if (graph.legs.some((leg) => leg.slippageBps !== uniformSlippageBps)) {
      throw new Error('The legs use different slippage limits; one Composer transaction applies a single limit.');
    }

    let result;
    try {
      result = await buildComposerPurchase({
        chain: graph.chainId,
        inputTokenAddress: inputAsset.address,
        // What the legs spend, never the whole deposit: a part the Bag keeps in the input asset is not swapped.
        inputAmountRaw: planned.totalRaw.toString(),
        legs,
        signerAddress: graph.wallet,
        slippageBps: uniformSlippageBps,
        ...(this.config.maxPriceImpactBps !== undefined ? { maxPriceImpactBps: this.config.maxPriceImpactBps } : {}),
      });
    } catch (err) {
      const notice = composerFallbackFrom(err);
      if (notice.reason === 'PRICE_IMPACT') throw new BagExecutionError('PRICE_IMPACT_REFUSED', notice.message, { composerFallback: notice });
      throw err;
    }

    const expectedOutputs: ExpectedOutput[] = [];
    // Keyed by leg id: the only place a caller reads per-leg detail from.
    const legQuotes: Record<string, { outputAmountRaw: string | null; outputDecimals: number | null; route: string | null }> = {};
    graph.legs.forEach((leg, graphIndex) => {
      // Composer's `swap_<i>` follows the planner's canonical leg order, not the graph's.
      const index = legIndexOf[graphIndex];
      const outputAmountRaw = composerLegSimulatedOutputRaw(result.outputs, index);
      // The enforced minimum is the engine's, at the swap; verification still checks what reached the wallet.
      expectedOutputs.push({
        legId: leg.id,
        asset: leg.targetAsset,
        quotedOutputRaw: outputAmountRaw,
        quotedOutputBasis: 'SIMULATION',
        minimumGuaranteedOutputRaw: null,
        providerEnforcedMinOutputRaw: composerLegEnforcedMinOutputRaw(result.outputs, index),
      });
      legQuotes[leg.id] = { outputAmountRaw, outputDecimals: null, route: null };
    });

    return {
      mode: 'SINGLE_TX',
      chainId: result.transactionRequest.chainId,
      transactions: [
        {
          to: result.transactionRequest.to,
          data: result.transactionRequest.data,
          value: result.transactionRequest.value,
          chainId: result.transactionRequest.chainId,
        },
      ],
      expectedOutputs,
      providerId: this.identify(),
      executionPlanHash: '', // Re-stamped by `compileBagExecution()` — see that file's own comment.
      providerMetadata: {
        userProxy: result.userProxy,
        approvals: result.approvals,
        legQuotes,
        priceImpact: result.priceImpact,
      },
    };
  }
}

/**
 * The graph's legs as Composer legs, planned by the SDK's partition planner (packages/bag-sdk/src/partition.ts) from
 * each leg's exact raw amount, exactly as the purchase path plans them. `legIndexOf[graphIndex]` is that leg's
 * Composer index. Null when a partition cannot express the legs (a leg under 1 bp).
 */
function toComposerLegs(graph: BagExecutionGraph): { legs: ComposerPurchaseLeg[]; legIndexOf: number[]; totalRaw: bigint } | null {
  let partitioned: ReturnType<typeof planPartitionLegs>;
  try {
    partitioned = planPartitionLegs(graph.legs.map((leg) => ({ token: leg.targetAsset.address, amountRaw: BigInt(leg.amountRaw) })));
  } catch (err) {
    if (err instanceof PartitionError) return null;
    throw err;
  }
  const position = new Map(partitioned.legs.map((l, i) => [l.token, i]));
  return {
    legs: partitioned.legs.map((l) => ({ address: l.token, weightBps: l.legBps, symbol: l.token })),
    legIndexOf: graph.legs.map((leg) => position.get(leg.targetAsset.address.toLowerCase())!),
    totalRaw: partitioned.totalRaw,
  };
}

export type { ChainId };
