/** Everything in this file is chain-neutral. A new chain implements ChainQuoter. */

export interface Leg {
  /** DEX router that executes this leg. */
  venue: string;
  /** Token route: first is sold, last is bought. */
  path: string[];
  amountIn: bigint;
  /** The transaction reverts if the user would receive less. */
  minOut: bigint;
}

export interface QuotedLeg extends Leg {
  expectedOut: bigint;
  /** How much worse the rate is than for a tiny trade, in basis points. */
  priceImpactBps: number;
}

export interface SwapRequest {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
}

export interface QuoteOptions {
  /** Accepted loss between quote and execution. Default 50 (0.5%). */
  slippageBps?: number;
  /** Quotes with a larger impact are refused. Default 500 (5%). */
  maxPriceImpactBps?: number;
}

/** What route search needs to know about a chain. */
export interface ChainQuoter {
  readonly venues: readonly string[];
  /** Tokens worth trying as an intermediate hop. */
  readonly hubs: readonly string[];
  /** Expected output, or null when the venue has no such route. */
  quoteRoute(venue: string, path: string[], amountIn: bigint): Promise<bigint | null>;
}

export interface Signer {
  address: string;
  /** Receives and returns a base64 transaction envelope. */
  signTransaction(xdr: string, networkPassphrase: string): Promise<string>;
}

export type BagErrorCode =
  | "INVALID_INPUT"
  | "NO_ROUTE"
  | "PRICE_IMPACT"
  | "QUOTE_EXPIRED"
  | "SIMULATION_FAILED"
  | "UNSAFE_AUTHORIZATION"
  | "SUBMIT_FAILED"
  | "TRANSACTION_FAILED"
  | "UNCONFIRMED";

export class BagError extends Error {
  constructor(
    readonly code: BagErrorCode,
    message: string,
    /** Set once a transaction was submitted. */
    readonly txHash?: string,
    /** The contract that refused a simulated call, and its error number. */
    readonly refusedBy?: { contract: string; code: number },
  ) {
    super(message);
    this.name = "BagError";
  }
}
