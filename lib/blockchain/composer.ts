import type { ChainId } from '@/types/basket-protocol';
import { composePurchase, composeRebalance, composeSettlementRedeem, composeSweep } from '@/lib/bag-composer/compose';
import { ownComposerAddress } from '@/lib/bag-composer/config';

// -----------------------------------------------------------------------------
// One-transaction trades: buy a Bag, sell one, rebalance one, or sell through
// RedeemSettlement. This file checks what is asked and names its parts;
// lib/bag-composer/ finds the routes and builds the transaction (docs/BAG_COMPOSER.md).
//
// Signs and sends nothing: `transactionRequest` goes to the user's wallet.
// -----------------------------------------------------------------------------

export interface ComposerPurchaseLeg {
  address: string;
  /** Share of the total input. All legs sum to exactly 10000. */
  weightBps: number;
  /** For error messages only. */
  symbol: string;
}

export interface ComposerPurchaseRequest {
  chain: ChainId;
  /** An ERC-20, or the native sentinel (NATIVE_ASSET_ADDRESS): ETH travels as the transaction's `value`, with no approval. */
  inputTokenAddress: string;
  inputAmountRaw: string;
  legs: ComposerPurchaseLeg[];
  /** The wallet that signs and receives. */
  signerAddress: string;
  /** Per swap; becomes each swap's on-chain minimum. */
  slippageBps: number;
  /** The most any single swap may cost, in bps. Omitted = the default (500). Raised only after the buyer accepted a reported impact. */
  maxPriceImpactBps?: number;
}

/** No BagComposer on this chain, or nothing to trade. */
export class ComposerIneligibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComposerIneligibleError';
  }
}

export function isComposerEligible(chain: ChainId, legs: readonly unknown[]): boolean {
  return ownComposerAddress(chain) !== null && legs.length > 0;
}

function assertEligible(chain: ChainId, parts: readonly unknown[], what: string): void {
  if (!isComposerEligible(chain, parts)) throw new ComposerIneligibleError(`Nothing can be ${what} on "${chain}": ${parts.length === 0 ? 'no tokens were given' : 'BagComposer is not deployed there'}.`);
}

export interface ComposerPriceImpact {
  /** The worst single swap of the transaction. */
  impactBps: number;
}

export interface ComposerApproval {
  token: string;
  spender: string;
  amountRaw: string;
}

/** What the transaction pays out per output port (`swap_<i>.amountOut`, `sweep_<i>.amountOut`, …). `minimum` is enforced on chain. */
export type ComposerOutputs = Record<
  string,
  { resource: { kind: 'native' } | { kind: 'erc20'; token: string }; amount: { estimate?: { value: bigint }; minimum?: { value: bigint } } }
>;

export interface ComposerSkippedInput {
  index: number;
  address: string;
  symbol: string;
  reason: string;
}

export interface ComposerPurchaseResult {
  /** Ready for the wallet as it is. */
  transactionRequest: { to: string; data: string; value: string; chainId: number };
  /** The contract that calls a settlement contract for the user: BagComposer. */
  userProxy: string;
  /** Exact ERC-20 approvals the signer still needs first; only ever for tokens being spent. */
  approvals: ComposerApproval[];
  outputs: ComposerOutputs;
  /** Wallet sales only: inputs left out because no pool can take them. */
  skipped?: ComposerSkippedInput[];
  priceImpact: ComposerPriceImpact | null;
}

/** Expected and minimum amounts of one output port, as raw decimal strings; null when the port is not there. */
export function composerPortAmounts(outputs: ComposerOutputs, port: string): { expected: string | null; min: string | null; token: string | null } {
  const out: ComposerOutputs[string] | undefined = outputs[port];
  return {
    expected: out?.amount.estimate ? out.amount.estimate.value.toString() : null,
    min: out?.amount.minimum ? out.amount.minimum.value.toString() : null,
    token: out && out.resource.kind === 'erc20' ? out.resource.token : null,
  };
}

/** The minimum BagComposer enforces for purchase leg `legIndex`: it reverts everything when less reaches the wallet. */
export function composerLegEnforcedMinOutputRaw(outputs: ComposerOutputs, legIndex: number): string | null {
  return composerPortAmounts(outputs, `swap_${legIndex}.amountOut`).min;
}

/** The quoted, not guaranteed, output of purchase leg `legIndex`. */
export function composerLegSimulatedOutputRaw(outputs: ComposerOutputs, legIndex: number): string | null {
  return composerPortAmounts(outputs, `swap_${legIndex}.amountOut`).expected;
}

/** One input into every leg. */
export async function buildComposerPurchase(request: ComposerPurchaseRequest): Promise<ComposerPurchaseResult> {
  assertEligible(request.chain, request.legs, 'bought');
  return composePurchase(request);
}

export interface ComposerSweepInput {
  address: string;
  amountRaw: string;
  /** For error messages only. */
  symbol: string;
}

export interface ComposerSweepRequest {
  chain: ChainId;
  inputs: ComposerSweepInput[];
  /** ERC-20 every input is sold into; ignored when `nativeOutput` is set. */
  outputTokenAddress: string;
  /** Sell into ETH instead of `outputTokenAddress`. */
  nativeOutput?: boolean;
  signerAddress: string;
  slippageBps: number;
  maxPriceImpactBps?: number;
  /**
   * Wallet sales only: drop inputs without a route and sell the rest. Never for a Bag redemption or a fee
   * settlement, where what is sold must match what is booked and attested.
   */
  skipUnroutable?: boolean;
}

/** The sale of input `index` reports under `sweep_<i>.amountOut`. */
export function sweepNodeId(index: number): string {
  return `sweep_${index}`;
}

/** Several tokens into one. Output indexes refer to `kept`, in the original order. */
export async function buildComposerSweep(request: ComposerSweepRequest): Promise<ComposerPurchaseResult & { kept: ComposerSweepInput[] }> {
  assertEligible(request.chain, request.inputs, 'sold');
  return composeSweep(request);
}

export interface ComposerRebalanceSell {
  address: string;
  amountRaw: string;
  symbol: string;
}

export interface ComposerRebalanceBuy {
  address: string;
  /** Share of the proceeds this token receives; all buys sum to exactly 10000. */
  weightBps: number;
  symbol: string;
}

export interface ComposerRebalanceRequest {
  chain: ChainId;
  sells: ComposerRebalanceSell[];
  buys: ComposerRebalanceBuy[];
  /** The stablecoin a many-to-many rebalance goes through. */
  hubTokenAddress: string;
  signerAddress: string;
  slippageBps: number;
  maxPriceImpactBps?: number;
}

export type RebalanceShape = 'ONE_SELL' | 'ONE_BUY' | 'HUB';

export const rebalanceSellNodeId = (i: number) => `rb_sell_${i}`;
export const rebalanceBuyNodeId = (j: number) => `rb_buy_${j}`;

/**
 * Which way the trades go. One sale into one buy is a straight swap, and so is one-to-many or many-to-one when the
 * hub stablecoin itself is traded; everything else is sold into the hub and bought from it.
 */
export function rebalanceShape(sells: number, buys: number, hubTraded = false): RebalanceShape {
  if (sells === 1 && buys === 1) return 'ONE_SELL';
  if (!hubTraded) return 'HUB';
  return sells === 1 ? 'ONE_SELL' : buys === 1 ? 'ONE_BUY' : 'HUB';
}

export async function buildComposerRebalance(request: ComposerRebalanceRequest): Promise<ComposerPurchaseResult & { shape: RebalanceShape }> {
  assertEligible(request.chain, request.sells, 'rebalanced');
  assertEligible(request.chain, request.buys, 'rebalanced');
  const hub = request.hubTokenAddress.toLowerCase();
  const sold = new Set<string>();
  for (const s of request.sells) {
    const a = s.address.toLowerCase();
    if (sold.has(a)) throw new Error(`${s.symbol} is sold twice.`);
    if (!/^\d+$/.test(s.amountRaw) || BigInt(s.amountRaw) <= BigInt(0)) throw new Error(`${s.symbol}: sell amount must be a positive integer.`);
    sold.add(a);
  }
  const bought = new Set<string>();
  for (const b of request.buys) {
    const a = b.address.toLowerCase();
    if (sold.has(a)) throw new Error(`${b.symbol} cannot be both sold and bought.`);
    if (bought.has(a)) throw new Error(`${b.symbol} is bought twice.`);
    if (!Number.isInteger(b.weightBps) || b.weightBps <= 0) throw new Error(`${b.symbol}: weight must be a positive whole number of bps.`);
    bought.add(a);
  }
  if (request.buys.reduce((sum, b) => sum + b.weightBps, 0) !== 10000) throw new Error('Buy weights must sum to exactly 10000 bps.');
  const shape = rebalanceShape(request.sells.length, request.buys.length, sold.has(hub) || bought.has(hub));
  // A stablecoin holding would need its own no-swap leg.
  if (shape === 'HUB' && (sold.has(hub) || bought.has(hub))) throw new Error('The hub stablecoin cannot itself be sold or bought in a many-to-many rebalance.');
  return composeRebalance(request, shape);
}

export interface ComposerSettlementRedeemRequest {
  chain: ChainId;
  inputs: ComposerSweepInput[];
  /** The settlement stablecoin. */
  outputTokenAddress: string;
  settlementAddress: string;
  settle: {
    redemptionId: `0x${string}`;
    user: `0x${string}`;
    creator: `0x${string}`;
    /** A fork's root creator (gets FORK_ROYALTY_SHARE_BPS of the fee), zero address otherwise. */
    rootCreator: `0x${string}`;
    contextHash: `0x${string}`;
    consumedBasis: bigint;
    lossCarry: bigint;
    feeRateBps: bigint;
    minUserProceeds: bigint;
    deadline: bigint;
    r: `0x${string}`;
    vs: `0x${string}`;
  };
  signerAddress: string;
  slippageBps: number;
}

/** Sells every input and pays the proceeds through RedeemSettlement, in one transaction. */
export async function buildComposerSettlementRedeem(request: ComposerSettlementRedeemRequest): Promise<ComposerPurchaseResult> {
  assertEligible(request.chain, request.inputs, 'settled');
  return composeSettlementRedeem(request);
}
