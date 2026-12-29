import { BagSdkError } from '../errors';

// -----------------------------------------------------------------------------
// Client for BAG's hosted partner API: list baskets, quote, and get unsigned
// buy and sell transactions. The caller names the server; nothing is signed or
// sent here.
//
// Every transaction is checked against the request before it is returned: the
// chain, the sender, the coin it carries, what it may be approved to take, and
// a positive minimum for each asset. These checks bound what can be spent. They
// do not decode the calldata, so simulate it in the wallet before signing.
// -----------------------------------------------------------------------------

export interface ApiToken { address: string; symbol: string; decimals: number; native: boolean }
export interface ApiBasket {
  id: string;
  name: string;
  symbol: string;
  description: string;
  chain: string;
  chainId: number;
  version: number;
  createdAt: string;
  assets: { address: string; symbol: string; decimals: number; weightBps: number; logoUrl: string | null }[];
  minInvestmentUsd: number;
  performanceFeeBps: number;
  payTokens: ApiToken[];
  definitionUrl: string;
}
export interface ApiBasketList { baskets: ApiBasket[]; nextCursor: string | null }
export interface ApiBuyLeg { address: string; symbol: string; decimals: number; spendRaw: string; expectedOutRaw: string | null; minOutRaw: string | null }
interface ApiPurchase {
  basketId: string;
  version: number;
  chain: string;
  chainId: number;
  payToken: ApiToken;
  amountRaw: string;
  spendRaw: string;
  legs: ApiBuyLeg[];
  adjustment: { rule: string; unavailable: { address: string; symbol: string }[] } | null;
}
export interface ApiQuote extends ApiPurchase { complete: boolean; quotedAt: string }
export interface ApiApproval { token: string; spender: string; amountRaw: string }
export interface ApiTransaction { chainId: number; from: string; to: string; data: string; value: string }
interface ApiSignable { account: string; approvals: ApiApproval[]; transaction: ApiTransaction; priceImpactBps: number | null; expiresAt: string }
export interface ApiBuy extends ApiPurchase, ApiSignable {}
export interface ApiSell extends ApiSignable {
  basketId: string;
  chain: string;
  chainId: number;
  receiveToken: ApiToken;
  legs: { address: string; symbol: string; decimals: number; amountRaw: string; expectedOutRaw: string | null; minOutRaw: string | null }[];
  skipped: { address: string; symbol: string }[];
  expectedOutRaw: string | null;
  minOutRaw: string | null;
}

/** A refusal from the server, with its stable code (for example VERSION_CHANGED or PRICE_IMPACT_TOO_HIGH). */
export class BagApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> | null) {
    super(message);
    this.name = 'BagApiError';
  }
}

export interface BagApiOptions {
  /** The BAG deployment to call, without a path. */
  baseUrl: string;
  /** Raises the rate limits. Keep it on your server: anything shipped to a browser is public. */
  apiKey?: string;
  fetch?: typeof fetch;
  /** Deadline of one request. Default 30000 ms. */
  timeoutMs?: number;
}

export interface BuyOptions { account: string; payToken: string; amountRaw: bigint; acceptedPriceImpactBps?: number }
export interface SellOptions { account: string; receiveToken: string; tokens: { address: string; amountRaw: bigint }[]; acceptedPriceImpactBps?: number }

const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const RAW = /^\d{1,78}$/;
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

function amount(value: unknown): bigint {
  if (typeof value !== 'string' || !RAW.test(value)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
  return BigInt(value);
}

function checkSignable(answer: ApiSignable, expected: { chainId: number; account: string; value: bigint; budget: Map<string, bigint> }, legs: { minOutRaw: string | null }[]): void {
  const tx = answer.transaction;
  if (tx?.chainId !== expected.chainId) throw new BagSdkError('CHAIN_MISMATCH');
  if (!same(tx.from, expected.account) || !ADDRESS.test(tx.to) || !/^0x([0-9a-fA-F]{2}){4,}$/.test(tx.data) || amount(tx.value) !== expected.value) {
    throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
  }
  if (!Array.isArray(answer.approvals)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
  const left = new Map(expected.budget);
  for (const a of answer.approvals) {
    const token = String(a.token).toLowerCase();
    const remaining = left.get(token);
    // One approval per token, for at most what the user chose to spend of it.
    if (remaining === undefined || !ADDRESS.test(a.spender) || amount(a.amountRaw) > remaining) throw new BagSdkError('APPROVAL_INVALID');
    left.delete(token);
  }
  if (legs.length === 0 || legs.some((l) => amount(l.minOutRaw) <= BigInt(0))) throw new BagSdkError('OUTPUT_INVALID');
}

export function createBagApi(options: BagApiOptions) {
  const root = `${options.baseUrl.replace(/\/+$/, '')}/api/v1`;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(path: string, body?: object): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    let status: number;
    let json: unknown;
    try {
      const res = await (options.fetch ?? globalThis.fetch)(`${root}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal,
      });
      status = res.status;
      json = await res.json().catch(() => null);
    } catch {
      throw new BagSdkError(signal.aborted ? 'HTTP_TIMEOUT' : 'HTTP_NETWORK_ERROR', 'The BAG API could not be reached.');
    }
    if (status >= 200 && status < 300 && json && typeof json === 'object') return json as T;
    const error = (json as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
    if (typeof error?.code !== 'string') throw new BagSdkError('HTTP_STATUS_ERROR', `The BAG API answered ${status}.`);
    throw new BagApiError(status, error.code, typeof error.message === 'string' ? error.message : error.code, (error.details as Record<string, unknown> | undefined) ?? null);
  }
  const path = (id: string, action = '') => `/baskets/${encodeURIComponent(id)}${action}`;

  return {
    listBaskets(query: { chain?: string; limit?: number; cursor?: string } = {}): Promise<ApiBasketList> {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));
      const text = q.toString();
      return call(`/baskets${text ? `?${text}` : ''}`);
    },

    getBasket(id: string): Promise<ApiBasket> {
      return call(path(id));
    },

    quote(basket: Pick<ApiBasket, 'id' | 'version'>, request: { payToken: string; amountRaw: bigint }): Promise<ApiQuote> {
      return call(path(basket.id, '/quote'), { payToken: request.payToken, amountRaw: request.amountRaw.toString(), version: basket.version });
    },

    /** Pass the basket the user was shown: a newer version is refused, and only its assets can be bought. */
    async buy(basket: Pick<ApiBasket, 'id' | 'version' | 'chainId' | 'assets'>, request: BuyOptions): Promise<ApiBuy> {
      const answer = await call<ApiBuy>(path(basket.id, '/buy'), { ...request, amountRaw: request.amountRaw.toString(), version: basket.version });
      const spend = amount(answer.spendRaw);
      if (answer.version !== basket.version || spend > request.amountRaw || !Array.isArray(answer.legs)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      if (answer.legs.some((l) => !basket.assets.some((a) => same(l.address, a.address)))) throw new BagSdkError('OUTPUT_INVALID');
      const native = same(ZERO, request.payToken);
      checkSignable(
        answer,
        { chainId: basket.chainId, account: request.account, value: native ? spend : BigInt(0), budget: native ? new Map() : new Map([[request.payToken.toLowerCase(), spend]]) },
        answer.legs
      );
      return answer;
    },

    async sell(basket: Pick<ApiBasket, 'id' | 'chainId'>, request: SellOptions): Promise<ApiSell> {
      const answer = await call<ApiSell>(path(basket.id, '/sell'), { ...request, tokens: request.tokens.map((t) => ({ address: t.address, amountRaw: t.amountRaw.toString() })) });
      const budget = new Map(request.tokens.map((t) => [t.address.toLowerCase(), t.amountRaw]));
      if (!same(answer.receiveToken?.address, request.receiveToken) || !Array.isArray(answer.legs)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      if (answer.legs.some((l) => budget.get(String(l.address).toLowerCase()) !== amount(l.amountRaw))) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      checkSignable(answer, { chainId: basket.chainId, account: request.account, value: BigInt(0), budget }, answer.legs);
      return answer;
    },
  };
}

export type BagApi = ReturnType<typeof createBagApi>;
