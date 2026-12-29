import { BagSdkError } from '../errors';

// -----------------------------------------------------------------------------
// Client for BAG's hosted partner API: list baskets, quote, sign a wallet in,
// get unsigned buy and sell transactions, and report what was sent so that BAG
// records it. The caller names the server; no transaction is signed or sent here.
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
interface ApiSignable { account: string; approvals: ApiApproval[]; transaction: ApiTransaction; orderId: string; expiresAt: string }
export interface ApiBuy extends ApiPurchase, ApiSignable {}
export interface ApiSell extends ApiSignable {
  basketId: string;
  chain: string;
  chainId: number;
  fractionBps: number;
  receiveToken: ApiToken;
  legs: { address: string; symbol: string; decimals: number; amountRaw: string; expectedOutRaw: string | null; minOutRaw: string }[];
  /** After the performance fee. */
  expectedOutRaw: string | null;
  minOutRaw: string;
  performanceFee: { rateBps: number; expectedRaw: string | null } | null;
}
export interface ApiSignInRequest { account: string; nonce: string; message: string; expiresAt: string }
/** A signed-in wallet. The token cannot move funds, but it reads and opens this wallet's orders: keep it private. */
export interface ApiSession { account: string; token: string; expiresAt: string }
export interface ApiOrder {
  id: string;
  side: 'BUY' | 'SELL';
  basketId: string;
  /** COMPLETED: verified on chain and recorded in BAG. */
  status: 'AWAITING_TRANSACTION' | 'CONFIRMING' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  txHash: string | null;
  failureCode: string | null;
  createdAt: string;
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
  /** Deadline of one request. Default 60000 ms: a sale with a performance fee takes several steps on the server. */
  timeoutMs?: number;
}

export interface BuyOptions { session: ApiSession; payToken: string; amountRaw: bigint; acceptedPriceImpactBps?: number }
/** fractionBps: part of the wallet's holding to sell; 10000 is all of it. */
export interface SellOptions { session: ApiSession; receiveToken: string; fractionBps: number }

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
  const timeoutMs = options.timeoutMs ?? 60_000;

  async function call<T>(path: string, body?: object, session?: ApiSession): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    let status: number;
    let json: unknown;
    try {
      const res = await (options.fetch ?? globalThis.fetch)(`${root}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}), ...(session ? { authorization: `Bearer ${session.token}` } : {}) },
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

    /**
     * Sign-in, step 1: the text for the wallet to sign with personal_sign. Only ever a BAG sign-in text for this
     * account is returned. Wallets that sign with their own key only; contract signatures (ERC-1271) are not supported.
     */
    async requestSignIn(account: string): Promise<ApiSignInRequest> {
      const asked = await call<ApiSignInRequest>('/auth/request', { account });
      const lines = String(asked.message).split('\n');
      if (!/^\S+ wants you to sign in with your Ethereum account:$/.test(lines[0]) || !same(lines[1], account) || !lines.includes(`Nonce: ${asked.nonce}`)) {
        throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      }
      return { account, nonce: asked.nonce, message: asked.message, expiresAt: asked.expiresAt };
    },

    /** Sign-in, step 2: exchanges the wallet's signature for a session of 24 hours. */
    async signIn(request: Pick<ApiSignInRequest, 'account' | 'nonce'>, signature: string): Promise<ApiSession> {
      const session = await call<ApiSession>('/auth/token', { account: request.account, nonce: request.nonce, signature });
      if (!same(session.account, request.account) || typeof session.token !== 'string') throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      return session;
    },

    /** Pass the basket the user was shown: a newer version is refused, and only its assets can be bought. */
    async buy(basket: Pick<ApiBasket, 'id' | 'version' | 'chainId' | 'assets'>, request: BuyOptions): Promise<ApiBuy> {
      const { session, ...order } = request;
      const answer = await call<ApiBuy>(path(basket.id, '/buy'), { ...order, amountRaw: request.amountRaw.toString(), version: basket.version }, session);
      const spend = amount(answer.spendRaw);
      if (answer.version !== basket.version || spend > request.amountRaw || !Array.isArray(answer.legs)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      if (answer.legs.some((l) => !basket.assets.some((a) => same(l.address, a.address)))) throw new BagSdkError('OUTPUT_INVALID');
      const native = same(ZERO, request.payToken);
      checkSignable(
        answer,
        { chainId: basket.chainId, account: session.account, value: native ? spend : BigInt(0), budget: native ? new Map() : new Map([[request.payToken.toLowerCase(), spend]]) },
        answer.legs
      );
      return answer;
    },

    /**
     * Sells part or all of what BAG recorded for this wallet. The server names the amounts: show `legs`, `minOutRaw`
     * and `performanceFee` to the user before signing.
     */
    async sell(basket: Pick<ApiBasket, 'id' | 'chainId'>, request: SellOptions): Promise<ApiSell> {
      const { session, ...order } = request;
      const answer = await call<ApiSell>(path(basket.id, '/sell'), order, session);
      if (!same(answer.receiveToken?.address, request.receiveToken) || answer.fractionBps !== request.fractionBps || !Array.isArray(answer.legs)) throw new BagSdkError('PROVIDER_RESPONSE_INVALID');
      if (amount(answer.minOutRaw) <= BigInt(0)) throw new BagSdkError('OUTPUT_INVALID');
      const budget = new Map(answer.legs.map((l) => [String(l.address).toLowerCase(), amount(l.amountRaw)]));
      checkSignable(answer, { chainId: basket.chainId, account: session.account, value: BigInt(0), budget }, answer.legs);
      return answer;
    },

    /** Call this as soon as the wallet returns the hash. Without it BAG does not record the trade. */
    reportTransaction(session: ApiSession, orderId: string, txHash: string): Promise<ApiOrder> {
      return call(`/orders/${encodeURIComponent(orderId)}`, { txHash }, session);
    },

    /** Poll until the status is no longer CONFIRMING. */
    getOrder(session: ApiSession, orderId: string): Promise<ApiOrder> {
      return call(`/orders/${encodeURIComponent(orderId)}`, undefined, session);
    },
  };
}

export type BagApi = ReturnType<typeof createBagApi>;
