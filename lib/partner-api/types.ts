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
  /** The creator's share of realized profit. Sales of such a basket are made in the BAG app (see /sell). */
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
  priceImpactBps: number | null;
  /** Ask for a new transaction after this. */
  expiresAt: string;
}

export interface ApiSellLeg {
  address: string;
  symbol: string;
  decimals: number;
  amountRaw: string;
  expectedOutRaw: string | null;
  minOutRaw: string | null;
}

export interface ApiSell {
  basketId: string;
  chain: string;
  chainId: number;
  account: string;
  receiveToken: ApiToken;
  legs: ApiSellLeg[];
  /** Tokens left out because they have no route right now. They stay in the wallet. */
  skipped: { address: string; symbol: string }[];
  expectedOutRaw: string | null;
  minOutRaw: string | null;
  approvals: ApiApproval[];
  transaction: ApiTransaction;
  priceImpactBps: number | null;
  expiresAt: string;
}

export const API_ERROR_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_API_KEY: 401,
  NOT_FOUND: 404,
  VERSION_CHANGED: 409,
  BASKET_UNAVAILABLE: 409,
  FEE_BEARING_SALE: 409,
  BODY_TOO_LARGE: 413,
  UNSUPPORTED_TOKEN: 422,
  AMOUNT_NOT_ACCEPTED: 422,
  INSUFFICIENT_BALANCE: 422,
  PRICE_IMPACT_TOO_HIGH: 422,
  NOTHING_TO_TRADE: 422,
  NO_ROUTE: 422,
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
