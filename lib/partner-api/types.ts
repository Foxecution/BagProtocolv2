// -----------------------------------------------------------------------------
// Partner API v1 (docs/PARTNER_API.md): what other wallets and apps receive.
// Nothing here names a routing provider: BAG can change its engine without
// changing these shapes. Amounts are integer strings in the token's smallest unit.
// -----------------------------------------------------------------------------

export interface ApiToken {
  address: string;
  symbol: string;
  decimals: number;
  /** True for the chain's own coin (ETH), written as the zero address. */
  native: boolean;
}

export interface ApiBasketAsset {
  address: string;
  symbol: string;
  decimals: number;
  weightBps: number;
  logoUrl: string | null;
}

export interface ApiBasket {
  id: string;
  name: string;
  symbol: string;
  description: string;
  chain: string;
  chainId: number;
  version: number;
  createdAt: string;
  assets: ApiBasketAsset[];
  /** Smallest payment, in USD. */
  minInvestmentUsd: number;
  /** The creator's share of realized profit. Taken on chain when a holder sells with a gain. */
  performanceFeeBps: number;
  /** Tokens accepted by /quote and /buy, and paid out by /sell. */
  payTokens: ApiToken[];
  /** bag.json of this exact version: check its hash with @bagprotocol/sdk. */
  definitionUrl: string;
}

export interface ApiBasketList {
  baskets: ApiBasket[];
  nextCursor: string | null;
}

export interface ApiBuyLeg {
  address: string;
  symbol: string;
  decimals: number;
  /** Part of the payment spent on this asset. */
  spendRaw: string;
  expectedOutRaw: string | null;
  minOutRaw: string | null;
}

/** Set when the basket's own rule changed the purchase because some assets have no route right now. */
export interface ApiAdjustment {
  rule: string;
  unavailable: { address: string; symbol: string }[];
}

interface ApiBuyBase {
  basketId: string;
  version: number;
  chain: string;
  chainId: number;
  payToken: ApiToken;
  /** What was asked for. */
  amountRaw: string;
  /** What is actually spent: less than amountRaw when part of the payment stays in the wallet. */
  spendRaw: string;
  legs: ApiBuyLeg[];
  adjustment: ApiAdjustment | null;
}

/** An estimate for display. Not signable, needs no wallet address. */
export interface ApiQuote extends ApiBuyBase {
  /** False when at least one asset could not be priced now; its leg has null amounts. */
  complete: boolean;
  quotedAt: string;
}

export interface ApiTransaction {
  chainId: number;
  from: string;
  to: string;
  data: string;
  value: string;
}

export interface ApiApproval {
  token: string;
  spender: string;
  amountRaw: string;
}

export interface ApiBuy extends ApiBuyBase {
  account: string;
  /** Send these first, in order. Already-granted allowances are left out. */
  approvals: ApiApproval[];
  /** Unsigned. The bought assets go to `from`. */
  transaction: ApiTransaction;
  /** Report the sent transaction to /orders/:id with this, or BAG does not record the purchase. */
  orderId: string;
  /** Ask for a new transaction after this. */
  expiresAt: string;
}

export interface ApiSellLeg {
  address: string;
  symbol: string;
  decimals: number;
  amountRaw: string;
  /** Of the receive token, before the performance fee. An asset that already is the receive token counts 1:1. */
  expectedOutRaw: string | null;
  minOutRaw: string;
}

export interface ApiSell {
  basketId: string;
  chain: string;
  chainId: number;
  account: string;
  fractionBps: number;
  receiveToken: ApiToken;
  legs: ApiSellLeg[];
  /** What the user ends up with, after the performance fee. */
  expectedOutRaw: string | null;
  minOutRaw: string;
  /** The creator's share of the profit, taken by the transaction itself. Null when none applies. */
  performanceFee: { rateBps: number; expectedRaw: string | null } | null;
  approvals: ApiApproval[];
  transaction: ApiTransaction;
  orderId: string;
  expiresAt: string;
}

export interface ApiSignInRequest {
  account: string;
  nonce: string;
  /** Sign exactly this text with personal_sign. */
  message: string;
  expiresAt: string;
}

export interface ApiSignIn {
  account: string;
  /** Send as `Authorization: Bearer <token>` on /buy, /sell and /orders. */
  token: string;
  expiresAt: string;
}

export const API_ORDER_STATUSES = ['AWAITING_TRANSACTION', 'CONFIRMING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED', 'EXPIRED'] as const;

export interface ApiOrder {
  id: string;
  side: 'BUY' | 'SELL';
  basketId: string;
  /** COMPLETED: verified on chain and recorded in BAG. */
  status: (typeof API_ORDER_STATUSES)[number];
  txHash: string | null;
  failureCode: string | null;
  createdAt: string;
}

export const API_ERROR_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_API_KEY: 401,
  SIGN_IN_REQUIRED: 401,
  SIGN_IN_FAILED: 401,
  NOT_FOUND: 404,
  VERSION_CHANGED: 409,
  BASKET_UNAVAILABLE: 409,
  NO_POSITION: 409,
  ORDER_IN_PROGRESS: 409,
  ORDER_CLOSED: 409,
  BODY_TOO_LARGE: 413,
  UNSUPPORTED_TOKEN: 422,
  AMOUNT_NOT_ACCEPTED: 422,
  INSUFFICIENT_BALANCE: 422,
  PRICE_IMPACT_TOO_HIGH: 422,
  NOTHING_TO_TRADE: 422,
  NO_ROUTE: 422,
  TRANSACTION_MISMATCH: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  TEMPORARILY_UNAVAILABLE: 503,
} as const;

export type ApiErrorCode = keyof typeof API_ERROR_STATUS;

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
