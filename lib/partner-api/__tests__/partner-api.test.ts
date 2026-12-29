import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import { privateKeyToAccount } from 'viem/accounts';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REBALANCE_RULE } from '@/types/basket-protocol';

// The routes end to end, with the database, the chain and the engine's HTTP mocked.
// Sign-in, allocation, purchase intents, limits, checks and response shapes are the real code.
// Sales are mocked at the app's redeem functions; partner-api.integration.test.ts runs both sides on a real database.

const db = vi.hoisted(() => ({ bag: vi.fn(), current: vi.fn(), versions: vi.fn(), list: vi.fn(), byIds: vi.fn(), limit: vi.fn() }));
const engine = vi.hoisted(() => ({ buy: vi.fn(), quote: vi.fn() }));
const sale = vi.hoisted(() => ({ create: vi.fn(), prepare: vi.fn(), cancel: vi.fn(), verify: vi.fn(), quote: vi.fn(), attest: vi.fn(), path: vi.fn(), get: vi.fn(), update: vi.fn() }));
const track = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({ nonces: new Map<string, { nonce: string; wallet_address: string; message: string; expires_at: string }>(), intents: new Map<string, any>() }));
const chain = vi.hoisted(() => ({ getBalance: vi.fn(), readContract: vi.fn() }));

// A wallet with code on some network would be asked there (lib/auth/contract-wallet.ts); these are plain keys.
vi.mock('@/lib/auth/contract-wallet', () => ({ contractWalletSigned: async () => false }));
vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => true, supabaseAdmin: () => ({
  from: () => ({ insert: async (row: { nonce: string; wallet_address: string; message: string; expires_at: string }) => (store.nonces.set(row.nonce, row), { error: null }) }),
  rpc: async (fn: string, a: Record<string, string>) => {
    if (fn === 'get_or_create_wallet_user') return { data: [{ id: `user-${a.p_wallet_address}`, wallet_address: a.p_wallet_address, display_name: null }], error: null };
    if (fn === 'consume_auth_nonce') {
      const row = store.nonces.get(a.p_nonce);
      if (row?.wallet_address !== a.p_wallet_address) return { data: [], error: null };
      store.nonces.delete(a.p_nonce);
      return { data: [row], error: null };
    }
    throw new Error(`unexpected rpc ${fn}`);
  },
}) }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }) }));
vi.mock('@/lib/server/purchase-intent-repo', () => {
  const get = (id: string) => store.intents.get(id) ?? null;
  const patch = (id: string, from: string, change: object) => {
    const now = get(id);
    if (now?.status !== from) return null;
    store.intents.set(id, { ...now, ...change });
    return get(id);
  };
  return {
    createPurchaseIntent: async (_: unknown, input: object) => {
      const id = `22222222-2222-4222-8222-${String(store.intents.size).padStart(12, '0')}`;
      store.intents.set(id, { createdAt: '2026-12-01T00:00:00Z', failureCode: null, ...input, id });
      return get(id);
    },
    findActivePurchaseIntentForBag: async (_: unknown, userId: string) => [...store.intents.values()].find((i) => i.userId === userId && ['READY', 'AWAITING_SIGNATURE', 'SUBMITTED', 'CONFIRMING'].includes(i.status)) ?? null,
    getPurchaseIntentForUser: async (_: unknown, id: string, userId: string) => (!get(id) ? { ok: false, error: 'NOT_FOUND' } : get(id).userId !== userId ? { ok: false, error: 'FORBIDDEN' } : { ok: true, intent: get(id) }),
    updatePurchaseIntentStatus: async (_: unknown, u: { id: string; from: string; to: string; steps?: unknown; failureCode?: string }) => patch(u.id, u.from, { status: u.to, ...(u.steps ? { steps: u.steps } : {}), ...(u.failureCode ? { failureCode: u.failureCode } : {}) }),
    updatePurchaseIntentSteps: async (_: unknown, id: string, status: string, steps: unknown) => patch(id, status, { steps }),
    listUnsettledPurchaseIntentsForUser: async () => [],
    markAccountingApplied: vi.fn(),
    markReconciliationApplied: vi.fn(),
  };
});
vi.mock('@/lib/server/redeem-intent-repo', () => ({ getRedeemIntentForUser: sale.get, updateRedeemIntentStatus: sale.update, findActiveRedeemIntentForBag: async () => null, listLiveSettlementAttestations: async () => [], listOpenRedeemIntentsForBag: async () => [] }));
vi.mock('@/lib/server/redeem-execution', () => ({ createRedeemIntentForUser: sale.create, prepareRedeemExecution: sale.prepare, cancelOpenRedeemIntent: sale.cancel, verifyRedeemExecution: sale.verify }));
vi.mock('@/lib/server/redeem-settlement-attestation', async (orig) => ({ ...(await orig<object>()), quoteSettlement: sale.quote, attestSettlement: sale.attest }));
vi.mock('@/lib/server/fee-redemption-path', () => ({ feeRedemptionPath: sale.path }));
vi.mock('@/lib/blockchain/composer-status', async (orig) => ({ ...(await orig<object>()), trackComposerTransaction: track }));
vi.mock('@/lib/server/bag-repo', () => ({ getBagById: db.bag, getCurrentBagVersion: db.current, getBagVersions: db.versions, listBags: db.list, getBagVersionsByIds: db.byIds }));
vi.mock('@/lib/server/rate-limit', async (orig) => ({ ...(await orig<object>()), checkRateLimit: db.limit }));
vi.mock('@/lib/server/asset-repo', () => ({
  listAssets: async () => [USDC, asset(A, 'AAA'), asset(B, 'BBB')],
  getAssetsByIdentities: async () => [USDC, asset(A, 'AAA')],
  getVerifiedIdentityKeys: async (_: unknown, ids: { chain: string; address: string }[]) => new Set(ids.map((i) => `${i.chain}:${i.address.toLowerCase()}`)),
}));
vi.mock('@/lib/server/stock-token-guard', () => ({ checkStockTokensForPurchase: async () => ({ ok: true }) }));
vi.mock('@/lib/server/bag-nav', () => ({ getBagNavSafe: async () => ({ ok: false, asset: {}, cause: 'x' }), getBagAssetHoldings: async () => [], priceHoldingsIndividually: async () => ({ prices: new Map(), failures: [] }) }));
vi.mock('@/lib/server/bag-share-state-repo', () => ({ getShareSupply: async () => ({ bagId: ID, totalSharesRaw: '0', shareDecimals: 18, updatedAt: '' }) }));
vi.mock('@/lib/server/payment-value', () => ({ valuePayment: async (_: unknown, amount: string) => ({ quoteAmount: amount, inputUsdPrice: '1' }) }));
vi.mock('@/lib/blockchain/rpc/clients', () => ({ getChainPublicClient: () => chain }));
vi.mock('@/lib/blockchain/composer', async (orig) => ({ ...(await orig<object>()), buildComposerPurchase: engine.buy }));
vi.mock('@/lib/blockchain/swap-quote', async (orig) => ({ ...(await orig<object>()), bagExecutionAdapter: { quoteExecutionPlan: engine.quote } }));

const ID = '11111111-1111-4111-8111-111111111111';
const USDC_ADDRESS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const NATIVE = '0x0000000000000000000000000000000000000000';
const A = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
const B = '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB';
// A throwaway key generated for this test only; it controls nothing.
const SIGNER = privateKeyToAccount(`0x${'33'.repeat(32)}`);
const WALLET = SIGNER.address;
const ROUTER = '0x7777777777777777777777777777777777777777';
const asset = (address: string, symbol: string, decimals = 18) => ({ id: symbol, chain: 'base', address, symbol, decimals, name: symbol, status: 'VERIFIED', assetType: 'crypto', createdAt: '', updatedAt: '' });
const USDC = asset(USDC_ADDRESS, 'USDC', 6);

const bag = (over = {}) => ({ id: ID, slug: 's', name: 'Two', symbol: 'TWO', description: 'd', creatorId: 'c', chain: 'base', strategyType: 'STATIC_BASKET', mutability: 'MUTABLE', status: 'ACTIVE', currentVersion: 3, currentVersionId: 'v3', parentBagId: null, createdAt: '2026-12-01T00:00:00.123456+00:00', updatedAt: '', ...over });
const recipe = (over = {}) => ({
  id: 'r', bagId: ID, name: 'Two', symbol: 'TWO', description: 'd', chain: 'base', strategyType: 'STATIC_BASKET', rebalanceRule: DEFAULT_REBALANCE_RULE, minInvestment: 1, maxAssets: 10, minWeightBps: 100, maxWeightBps: 9000, mutability: 'MUTABLE', version: 3, createdAt: '',
  // B before A: the engine gets legs in address order, answers must still line up.
  assets: [{ chain: 'base', address: B, symbol: 'BBB', decimals: 18, weightBps: 7000 }, { chain: 'base', address: A, symbol: 'AAA', decimals: 18, weightBps: 3000 }],
  ...over,
});
const version = (over = {}) => ({ id: 'v3', bagId: ID, version: 3, compositionHash: 'h', recipe: recipe(over), createdBy: 'c', reason: '', createdAt: '' });

const port = (value: bigint, min: bigint | null, token: string) => ({ resource: { kind: 'erc20', token }, amount: { estimate: { value }, ...(min === null ? {} : { minimum: { value: min } }) } });
type BuyRequest = { inputTokenAddress: string; inputAmountRaw: string; legs: { address: string; weightBps: number }[] };
/** What the engine returns for a request; each output encodes the leg's weight so mixed-up legs are visible. */
function builtBuy(r: BuyRequest, over: Record<string, unknown> = {}) {
  const native = r.inputTokenAddress === NATIVE;
  return {
    transactionRequest: { to: ROUTER, data: '0x12345678', value: native ? r.inputAmountRaw : '0', chainId: 84532 },
    approvals: native ? [] : [{ token: r.inputTokenAddress, spender: ROUTER, amountRaw: r.inputAmountRaw }],
    outputs: Object.fromEntries(r.legs.map((l, i) => [`swap_${i}.amountOut`, port(BigInt(l.weightBps), BigInt(l.weightBps - 100), l.address)])),
    priceImpact: { impactBps: 12, inputValueUsd: null, outputValueUsd: null, unpricedInputs: [], unpricedOutputs: [] },
    userProxy: ROUTER,
    ...over,
  };
}

import { GET as listRoute, OPTIONS } from '@/app/api/v1/baskets/route';
import { GET as getRoute } from '@/app/api/v1/baskets/[id]/route';
import { POST as quoteRoute } from '@/app/api/v1/baskets/[id]/quote/route';
import { POST as buyRoute } from '@/app/api/v1/baskets/[id]/buy/route';
import { POST as sellRoute } from '@/app/api/v1/baskets/[id]/sell/route';
import { POST as requestRoute } from '@/app/api/v1/auth/request/route';
import { POST as tokenRoute } from '@/app/api/v1/auth/token/route';
import { GET as orderRoute, POST as reportRoute } from '@/app/api/v1/orders/[id]/route';
import { GET as openApiRoute } from '@/app/api/v1/openapi.json/route';
import { partnerApiOpenApi } from '../openapi';
import { priceImpactError } from '@/lib/blockchain/__tests__/composer-fixtures';
import { createSessionToken, verifySessionToken } from '@/lib/auth/session';
import { consumeNonce } from '@/lib/auth/nonce';
import { ExecutionPriceTooLowError } from '@/lib/server/redeem-fee-attestation';
import { AnotherSaleOpenError, SettlementStateChangedError } from '@/lib/server/redeem-settlement-attestation';
import { createBagApi, type ApiSession } from '@/packages/bag-sdk/src/adapters/api';

const ctx = (id = ID) => ({ params: Promise.resolve({ id }) });
const req = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://bag.test/api/v1${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-real-ip': '9.9.9.9', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
const buyBody = (over = {}) => ({ payToken: USDC_ADDRESS, amountRaw: '100000000', version: 3, ...over });
const sellBody = (over = {}) => ({ receiveToken: USDC_ADDRESS, fractionBps: 5000, ...over });
let session: ApiSession;
const auth = () => ({ authorization: `Bearer ${session.token}` });
const buy = async (over = {}) => read(await buyRoute(req('/x', buyBody(over), auth()), ctx()));
const sell = async (over = {}) => read(await sellRoute(req('/x', sellBody(over), auth()), ctx()));
const order = async (id: string, headers = auth()) => read(await orderRoute(req('/x', undefined, headers), ctx(id)));
const report = async (id: string, txHash: string) => read(await reportRoute(req('/x', { txHash }, auth()), ctx(id)));
const HASH = `0x${'ab'.repeat(32)}`;
const requestSignIn = async () => (await read(await requestRoute(req('/x', { account: WALLET }), ctx()))).json;
const token = async (body: object) => read(await tokenRoute(req('/x', body), ctx()));
async function signIn(): Promise<ApiSession> {
  const asked = await requestSignIn();
  return (await token({ account: WALLET, nonce: asked.nonce, signature: await SIGNER.signMessage({ message: asked.message }) })).json;
}
const read = async (res: Response) => ({ status: res.status, json: await res.json(), headers: res.headers });

const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(partnerApiOpenApi, 'api');
function expectShape(name: string, value: unknown) {
  const ok = ajv.validate({ $ref: `api#/components/schemas/${name}` }, value);
  expect(ok, JSON.stringify(ajv.errors)).toBe(true);
}

beforeAll(() => {
  vi.stubEnv('SESSION_SECRET', 'x'.repeat(48));
  vi.stubEnv('APP_ORIGIN', 'https://bag.test');
});

beforeEach(async () => {
  vi.clearAllMocks();
  store.nonces.clear();
  store.intents.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('BAG_PARTNER_API_ENABLED', 'true');
  vi.stubEnv('BAG_COMPOSER_ADDRESS_BASE_TESTNET', '0x00000000000000000000000000000000000c0de0');
  vi.stubEnv('BAG_PARTNER_API_KEYS', `acme:${createHash('sha256').update('acme-key').digest('hex')}`);
  db.bag.mockResolvedValue(bag());
  db.current.mockResolvedValue(version());
  db.versions.mockResolvedValue([version()]);
  db.limit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  chain.getBalance.mockResolvedValue(BigInt('1' + '0'.repeat(20)));
  chain.readContract.mockResolvedValue(BigInt('1' + '0'.repeat(20)));
  engine.buy.mockImplementation(async (r: BuyRequest) => builtBuy(r));
  sale.get.mockResolvedValue({ ok: false, error: 'NOT_FOUND' });
  sale.path.mockReturnValue('SETTLEMENT');
  sale.cancel.mockResolvedValue({ ok: true, value: { result: 'CLOSED', status: 'CANCELLED' } });
  track.mockResolvedValue({ kind: 'PENDING' });
  session = await signIn();
  db.limit.mockClear();
});

describe('access', () => {
  it('is off unless enabled', async () => {
    vi.stubEnv('BAG_PARTNER_API_ENABLED', '');
    for (const res of [await listRoute(req('/baskets'), ctx()), await buyRoute(req('/x', buyBody()), ctx()), openApiRoute()]) expect(res.status).toBe(404);
    expect(db.list).not.toHaveBeenCalled();
    expect(db.limit).not.toHaveBeenCalled();
  });

  it('any origin may call, without credentials', async () => {
    const res = OPTIONS();
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.has('access-control-allow-credentials')).toBe(false);
    expect((await buy()).headers.get('access-control-allow-origin')).toBe('*');
  });

  it('limits anonymous callers by IP and partners by key; trades also share one total', async () => {
    await buy();
    expect(db.limit.mock.calls.map((c) => [c[1], c[2].maxRequests])).toEqual([['partner-api:trade:ip:9.9.9.9', 10], ['partner-api:trade:all', 120]]);
    db.limit.mockClear();
    db.list.mockResolvedValue([]);
    db.byIds.mockResolvedValue(new Map());
    await listRoute(req('/baskets', undefined, { 'x-api-key': 'acme-key' }), ctx());
    expect(db.limit.mock.calls.map((c) => [c[1], c[2].maxRequests])).toEqual([['partner-api:read:key:acme', 600]]);
  });

  it('refuses an unknown key, and answers 429 with Retry-After', async () => {
    const bad = await read(await buyRoute(req('/x', buyBody(), { ...auth(), 'x-api-key': 'nope' }), ctx()));
    expect([bad.status, bad.json.error.code]).toEqual([401, 'INVALID_API_KEY']);
    db.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const limited = await buy();
    expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '17']);
    expect(engine.buy).not.toHaveBeenCalled();
  });
});

describe('sign-in', () => {
  it('a signature gives a token for this wallet, once', async () => {
    const asked = await requestSignIn();
    expectShape('SignInMessage', asked);
    expect(asked.message).toContain('bag.test wants you to sign in');
    const proof = { account: WALLET, nonce: asked.nonce, signature: await SIGNER.signMessage({ message: asked.message }) };
    const { status, json } = await token(proof);
    expect(status).toBe(200);
    expectShape('SignIn', json);
    expect((await token(proof)).json.error.code).toBe('SIGN_IN_FAILED');
  });

  it('refuses a signature of another key, and one for another account', async () => {
    const other = privateKeyToAccount(`0x${'44'.repeat(32)}`);
    let asked = await requestSignIn();
    expect((await token({ account: WALLET, nonce: asked.nonce, signature: await other.signMessage({ message: asked.message }) })).status).toBe(401);
    asked = await requestSignIn();
    expect((await token({ account: other.address, nonce: asked.nonce, signature: await other.signMessage({ message: asked.message }) })).status).toBe(401);
  });

  it('is separate from the BAG site: neither signature nor token works on the other side', async () => {
    expect(await verifySessionToken(session.token)).toBeNull();
    const asked = await requestSignIn();
    expect(await consumeNonce(WALLET, asked.nonce)).toBeNull();
    const web = await createSessionToken({ userId: 'u', walletAddress: WALLET });
    expect((await order(ID, { authorization: `Bearer ${web}` })).json.error.code).toBe('SIGN_IN_REQUIRED');
  });

  it('buy, sell and orders need it; quotes do not', async () => {
    for (const res of [await buyRoute(req('/x', buyBody()), ctx()), await sellRoute(req('/x', sellBody()), ctx()), await orderRoute(req('/x'), ctx()), await reportRoute(req('/x', { txHash: HASH }), ctx()), await buyRoute(req('/x', buyBody(), { authorization: 'Bearer a.b.c' }), ctx())]) {
      const { status, json } = await read(res);
      expect([status, json.error.code]).toEqual([401, 'SIGN_IN_REQUIRED']);
    }
    expect(engine.buy).not.toHaveBeenCalled();
  });
});

describe('baskets', () => {
  it('lists public baskets with a cursor, and passes the filters on', async () => {
    db.list.mockResolvedValue([bag(), bag({ id: 'b2', currentVersionId: 'gone' }), bag({ id: 'b3' })]);
    db.byIds.mockResolvedValue(new Map([['v3', version()]]));
    const { status, json } = await read(await listRoute(req('/baskets?chain=base&limit=2&cursor=2026-12-02T00:00:00.000001+00:00'), ctx()));
    expect(status).toBe(200);
    expectShape('BasketList', json);
    expect(json.baskets.map((b: { id: string }) => b.id)).toEqual([ID]); // the one without a stored version is left out
    expect(json.nextCursor).toBe(bag().createdAt);
    expect(db.list.mock.calls[0][1]).toEqual({ status: 'ACTIVE', limit: 3, chain: 'base', createdBefore: '2026-12-02T00:00:00.000001+00:00' });
  });

  it('rejects bad filters', async () => {
    for (const q of ['chain=solana', 'limit=0', 'limit=51', 'limit=abc', 'cursor=1;drop']) {
      expect((await listRoute(req(`/baskets?${q}`), ctx())).status, q).toBe(400);
    }
  });

  it('serves one basket; drafts and malformed ids are 404', async () => {
    const { json } = await read(await getRoute(req('/x'), ctx()));
    expectShape('Basket', json);
    expect(json).toMatchObject({ chainId: 84532, version: 3, performanceFeeBps: 0, payTokens: [{ address: USDC_ADDRESS, native: false }, { address: NATIVE, native: true }] });
    db.bag.mockResolvedValue(bag({ status: 'DRAFT' }));
    expect((await getRoute(req('/x'), ctx())).status).toBe(404);
    expect((await getRoute(req('/x'), ctx('nope'))).status).toBe(404);
  });
});

describe('quote', () => {
  it('estimates without a wallet and marks an unpriced asset', async () => {
    engine.quote.mockImplementation(async (plan: { steps: unknown[] }) => ({ steps: plan.steps.map((step, i) => ({ step, quote: i === 0 ? { outputAmountRaw: '5', minOutputRaw: '4' } : null, error: null })) }));
    const { status, json } = await read(await quoteRoute(req('/x', { payToken: USDC_ADDRESS, amountRaw: '100000000' }), ctx()));
    expect(status).toBe(200);
    expectShape('Quote', json);
    expect(json).toMatchObject({ complete: false, spendRaw: '100000000', version: 3 });
    expect(json.legs.map((l: { spendRaw: string; expectedOutRaw: string | null }) => [l.spendRaw, l.expectedOutRaw])).toEqual([['70000000', '5'], ['30000000', null]]);
    expect(engine.buy).not.toHaveBeenCalled();
  });
});

describe('buy', () => {
  it('returns one unsigned transaction, with each asset matched to its own amounts', async () => {
    const { status, json } = await buy();
    expect(status).toBe(200);
    expectShape('Buy', json);
    expect(json.legs).toMatchObject([
      { address: B, spendRaw: '70000000', expectedOutRaw: '7000', minOutRaw: '6900' },
      { address: A, spendRaw: '30000000', expectedOutRaw: '3000', minOutRaw: '2900' },
    ]);
    expect(json.transaction).toEqual({ chainId: 84532, from: WALLET, to: ROUTER, data: '0x12345678', value: '0' });
    expect(json.approvals).toEqual([{ token: USDC_ADDRESS, spender: ROUTER, amountRaw: '100000000' }]);
    expect(engine.buy.mock.calls[0][0]).toMatchObject({ signerAddress: WALLET.toLowerCase(), inputAmountRaw: '100000000' });
  });

  it('native coin: no approval, the transaction carries the payment', async () => {
    const { json } = await buy({ payToken: NATIVE, amountRaw: '2000000000000000000' });
    expect([json.approvals, json.transaction.value]).toEqual([[], '2000000000000000000']);
  });

  it('never leaks the engine: no internal name, address or message', async () => {
    const answers = [JSON.stringify((await buy()).json)];
    engine.buy.mockRejectedValue(new Error('BagComposer at https://node.internal/secret-engine-key said no'));
    const refused = await buy();
    expect([refused.status, refused.json.error.code]).toEqual([422, 'NO_ROUTE']);
    vi.stubEnv('BAG_COMPOSER_ADDRESS_BASE_TESTNET', '');
    const off = await buy();
    expect([off.status, off.json.error.code]).toEqual([422, 'NO_ROUTE']);
    for (const text of [...answers, JSON.stringify(refused.json), JSON.stringify(off.json)]) expect(text).not.toMatch(/composer|node\.internal|secret/i);
  });

  it('reports a high price impact, and passes on what the user accepted', async () => {
    engine.buy.mockRejectedValueOnce(priceImpactError(820));
    expect((await buy()).json.error).toMatchObject({ code: 'PRICE_IMPACT_TOO_HIGH', details: { priceImpactBps: 820, limitBps: 500, maxAcceptableBps: 1500 } });
    expect(engine.buy.mock.calls[0][0]).not.toHaveProperty('maxPriceImpactBps');
    await buy({ acceptedPriceImpactBps: 820 });
    expect(engine.buy.mock.calls[1][0].maxPriceImpactBps).toBe(920);
  });

  it('refuses when the basket changed, before or during preparation', async () => {
    const before = await buy({ version: 2 });
    expect([before.status, before.json.error]).toMatchObject([409, { code: 'VERSION_CHANGED', details: { currentVersion: 3 } }]);
    expect(engine.buy).not.toHaveBeenCalled();
    db.current.mockResolvedValueOnce(version()).mockResolvedValue({ ...version(), version: 4 });
    const during = await buy();
    expect(during.json).toMatchObject({ error: { code: 'VERSION_CHANGED', details: { currentVersion: 4 } } });
    expect(during.json.transaction).toBeUndefined();
  });

  it('refuses a built transaction that could take more than was asked, or has no minimum', async () => {
    const cases: [string, (r: BuyRequest) => unknown, string][] = [
      ['approval above the payment', (r) => builtBuy(r, { approvals: [{ token: USDC_ADDRESS, spender: ROUTER, amountRaw: '100000001' }] }), 'INTERNAL'],
      ['approval for another token', (r) => builtBuy(r, { approvals: [{ token: A, spender: ROUTER, amountRaw: '1' }] }), 'INTERNAL'],
      ['carries ETH', (r) => builtBuy(r, { transactionRequest: { to: ROUTER, data: '0x12345678', value: '1', chainId: 84532 } }), 'INTERNAL'],
      ['another chain', (r) => builtBuy(r, { transactionRequest: { to: ROUTER, data: '0x12345678', value: '0', chainId: 1 } }), 'INTERNAL'],
      ['no minimum', (r) => builtBuy(r, { outputs: { 'swap_0.amountOut': port(BigInt('1'), null, A), 'swap_1.amountOut': port(BigInt('1'), BigInt('1'), B) } }), 'NO_ROUTE'],
    ];
    for (const [name, build, code] of cases) {
      engine.buy.mockImplementationOnce(async (r: BuyRequest) => build(r));
      const { json } = await buy();
      expect(json.error?.code, name).toBe(code);
      expect(json.transaction, name).toBeUndefined();
      expectShape('Error', json);
    }
  });

  it('checks the wallet balance first', async () => {
    chain.readContract.mockResolvedValue(BigInt('99999999'));
    expect((await buy()).json.error).toMatchObject({ code: 'INSUFFICIENT_BALANCE', details: { balanceRaw: '99999999' } });
    chain.readContract.mockRejectedValue(new Error('rpc https://key@host'));
    expect((await buy()).json.error.code).toBe('TEMPORARILY_UNAVAILABLE');
    expect(engine.buy).not.toHaveBeenCalled();
  });

  it('spends only what is swapped when the basket holds the pay token', async () => {
    db.current.mockResolvedValue(version({ assets: [{ chain: 'base', address: USDC_ADDRESS, symbol: 'USDC', decimals: 6, weightBps: 4000 }, { chain: 'base', address: A, symbol: 'AAA', decimals: 18, weightBps: 6000 }] }));
    const { json } = await buy();
    expect([json.amountRaw, json.spendRaw, json.approvals[0].amountRaw, json.legs.length]).toEqual(['100000000', '60000000', '60000000', 1]);
  });

  it('validates the body', async () => {
    for (const over of [{ amountRaw: '1.5' }, { amountRaw: '0' }, { amountRaw: 5 }, { account: WALLET }, { version: undefined }, { acceptedPriceImpactBps: 1501 }, { extra: 1 }]) {
      expect((await buy(over)).status, JSON.stringify(over)).toBe(400);
    }
    expect((await buyRoute(req('/x', '{', auth()), ctx())).status).toBe(400);
    expect((await buyRoute(req('/x', ' '.repeat(17000), auth()), ctx())).status).toBe(413);
    expect((await buy({ payToken: B })).json.error.code).toBe('UNSUPPORTED_TOKEN');
    expect((await buy({ amountRaw: '10' })).json.error.code).toBe('AMOUNT_NOT_ACCEPTED'); // below the basket's minimum
  });
});

describe('orders', () => {
  it('records the purchase with the app only after the chain confirms this exact transaction', async () => {
    const { json: bought } = await buy();
    expect(store.intents.get(bought.orderId)).toMatchObject({ userId: `user-${WALLET.toLowerCase()}`, bagId: ID, status: 'AWAITING_SIGNATURE', depositAmount: '100' });
    expect((await order(bought.orderId)).json.status).toBe('AWAITING_TRANSACTION');

    const sent = await report(bought.orderId, HASH);
    expect(sent.status).toBe(200);
    expectShape('Order', sent.json);
    expect(sent.json).toMatchObject({ side: 'BUY', basketId: ID, status: 'CONFIRMING', txHash: HASH });
    expect(track.mock.calls[0][0]).toMatchObject({ txHash: HASH, chain: 'base', recipient: WALLET.toLowerCase(), expectedTransaction: { to: ROUTER, data: '0x12345678', value: '0' } });
    expect((await report(bought.orderId, HASH)).json.status).toBe('CONFIRMING'); // reporting twice is harmless

    track.mockResolvedValue({ kind: 'FAILED', failureCode: 'TRANSACTION_REVERTED', message: 'x' });
    expect((await order(bought.orderId)).json).toMatchObject({ status: 'FAILED', failureCode: 'TRANSACTION_REVERTED' });
    expect((await report(bought.orderId, `0x${'cd'.repeat(32)}`)).json.error).toMatchObject({ code: 'ORDER_CLOSED', details: { status: 'FAILED' } });
  });

  it('refuses a hash the chain shows to be another transaction, and keeps the order open', async () => {
    const { json: bought } = await buy();
    track.mockResolvedValue({ kind: 'FAILED', failureCode: 'VERIFICATION_FAILED', message: 'x' });
    expect((await report(bought.orderId, HASH)).json.error.code).toBe('TRANSACTION_MISMATCH');
    expect((await order(bought.orderId)).json).toMatchObject({ status: 'AWAITING_TRANSACTION', txHash: null });
  });

  it('takes the new hash of a sped-up transaction', async () => {
    const { json: bought } = await buy();
    await report(bought.orderId, HASH);
    const faster = `0x${'cd'.repeat(32)}`;
    expect((await report(bought.orderId, faster)).json).toMatchObject({ status: 'CONFIRMING', txHash: faster });
  });

  it("another wallet's order, an unknown one and a malformed id all read as not found", async () => {
    const { json: bought } = await buy();
    store.intents.set(bought.orderId, { ...store.intents.get(bought.orderId), userId: 'someone' });
    for (const id of [bought.orderId, ID, 'nope']) expect((await order(id)).status, id).toBe(404);
  });

  it('a new purchase replaces an unsigned one, and waits for a sent one', async () => {
    const { json: first } = await buy();
    const { json: second } = await buy();
    expect((await order(first.orderId)).json.status).toBe('CANCELLED');
    await report(second.orderId, HASH);
    const blocked = await buy();
    expect([blocked.status, blocked.json.error]).toMatchObject([409, { code: 'ORDER_IN_PROGRESS', details: { orderId: second.orderId } }]);
  });

  it('validates the hash', async () => {
    const { json: bought } = await buy();
    expect((await report(bought.orderId, '0x12')).status).toBe(400);
  });
});

describe('sell', () => {
  const SALE = '33333333-3333-4333-8333-333333333333';
  const step = (over = {}) => ({ stepIndex: 0, action: 'SWAP', targetSymbol: 'AAA', inputAsset: { chain: 'base', address: A }, outputAsset: { chain: 'base', address: USDC_ADDRESS }, sourceChain: 'base', inputAmountRaw: '500', outputAmountRaw: '90', providerEnforcedMinOutputRaw: '80', minOutputRaw: null, status: 'PENDING', txHash: null, ...over });
  const tx = { to: ROUTER, data: '0x12345678', value: '0', chainId: 84532, approvals: [{ token: A, spender: ROUTER, amountRaw: '500' }] };
  const intent = (over = {}) => ({ id: SALE, bagId: ID, walletAddress: WALLET.toLowerCase(), status: 'READY', steps: [step()], composerTransaction: tx, expiresAt: '2026-12-29T00:02:00.000Z', createdAt: 'c', failureCode: null, ...over });
  const deadline = 1798502400;
  beforeEach(() => {
    sale.create.mockResolvedValue({ ok: true, value: intent() });
    sale.prepare.mockResolvedValue({ ok: true, value: intent({ status: 'AWAITING_SIGNATURE' }) });
    sale.quote.mockResolvedValue({ plan: { consumedBasisRaw: '40', lossCarryRaw: '0', feeRateBps: 1000, minUserProceedsRaw: '76' } });
    sale.attest.mockResolvedValue({ composerTransaction: tx, deadline });
  });
  const withFee = () => {
    db.bag.mockResolvedValue(bag({ performanceFeeBpsLocked: 1000 }));
    sale.create.mockResolvedValue({ ok: true, value: intent({ composerTransaction: null }) });
  };

  it('returns one unsigned sale of the recorded holding, with an order to report to', async () => {
    const { status, json } = await sell();
    expect(status, JSON.stringify(json)).toBe(200);
    expectShape('Sell', json);
    expect(sale.create.mock.calls[0][0]).toMatchObject({ bagId: ID, fractionBps: 5000, outputAssetId: 'USDC', session: { userId: `user-${WALLET.toLowerCase()}` } });
    expect(json).toMatchObject({ orderId: SALE, expectedOutRaw: '90', minOutRaw: '80', performanceFee: null, approvals: [{ token: A, amountRaw: '500' }], transaction: { from: WALLET, value: '0' }, expiresAt: '2026-12-29T00:02:00.000Z' });
    expect(sale.attest).not.toHaveBeenCalled();
  });

  it('a fee-bearing basket goes through the fee settlement: the creator is paid in the same transaction', async () => {
    withFee();
    const { status, json } = await sell();
    expect(status, JSON.stringify(json)).toBe(200);
    expectShape('Sell', json);
    // 90 expected, 40 paid for it: 10% of the gain of 50 is 5.
    expect(json).toMatchObject({ performanceFee: { rateBps: 1000, expectedRaw: '5' }, expectedOutRaw: '85', minOutRaw: '76', expiresAt: new Date(deadline * 1000).toISOString() });
    expect(sale.quote.mock.invocationCallOrder[0]).toBeLessThan(sale.attest.mock.invocationCallOrder[0]);
    expect(sale.prepare).not.toHaveBeenCalled();
  });

  it("never sells a fee-bearing basket without the settlement, but the creator's own holding owes nothing", async () => {
    withFee();
    sale.path.mockReturnValue('FEE_ROUTER');
    expect((await sell()).status).toBe(503);
    expect(sale.create).not.toHaveBeenCalled();
    expect((await sell({ receiveToken: NATIVE })).json.error.code).toBe('UNSUPPORTED_TOKEN');
    db.bag.mockResolvedValue(bag({ performanceFeeBpsLocked: 1000, creatorId: `user-${WALLET.toLowerCase()}` }));
    sale.create.mockResolvedValue({ ok: true, value: intent() });
    expect((await sell()).json.performanceFee).toBeNull();
  });

  it('closes what it opened when the sale cannot be handed out', async () => {
    withFee();
    const cases: [Error, number, string][] = [
      [new ExecutionPriceTooLowError(A, 900, 500), 422, 'PRICE_IMPACT_TOO_HIGH'],
      [new SettlementStateChangedError(), 409, 'ORDER_CLOSED'],
      [new AnotherSaleOpenError('other'), 409, 'ORDER_IN_PROGRESS'],
      [new Error('private 0xkey'), 500, 'INTERNAL'],
    ];
    for (const [err, status, code] of cases) {
      sale.cancel.mockClear();
      sale.quote.mockRejectedValueOnce(err);
      const res = await sell();
      expect([res.status, res.json.error.code]).toEqual([status, code]);
      expect(JSON.stringify(res.json)).not.toContain('private');
      expect(sale.cancel).toHaveBeenCalledWith(expect.anything(), expect.anything(), SALE);
    }
    db.bag.mockResolvedValue(bag());
    expect((await sell()).json.error.code).toBe('NO_ROUTE'); // built as one transaction per asset
    sale.create.mockResolvedValue({ ok: true, value: intent({ steps: [step({ providerEnforcedMinOutputRaw: null })] }) });
    expect((await sell()).json.error.code).toBe('NO_ROUTE');
    sale.create.mockResolvedValue({ ok: true, value: intent({ composerTransaction: { ...tx, approvals: [{ token: A, spender: ROUTER, amountRaw: '501' }] } }) });
    expect((await sell()).json.error.code).toBe('INTERNAL');
  });

  it('a sale left unsigned is closed and replaced; one still valid on chain says when to retry', async () => {
    sale.create.mockResolvedValueOnce({ ok: false, error: { kind: 'REDEEM_IN_PROGRESS', intentId: 'old' } });
    expect((await sell()).status).toBe(200);
    expect(sale.cancel).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'old');
    sale.create.mockResolvedValue({ ok: false, error: { kind: 'REDEEM_IN_PROGRESS', intentId: 'old', retryAfterSeconds: 90 } });
    const res = await sell();
    expect([res.status, res.json.error.code, res.headers.get('retry-after')]).toEqual([409, 'ORDER_IN_PROGRESS', '90']);
  });

  it('an archived basket can still be sold; without a recorded holding there is nothing to sell', async () => {
    db.bag.mockResolvedValue(bag({ status: 'ARCHIVED' }));
    expect((await sell()).status).toBe(200);
    sale.create.mockResolvedValue({ ok: false, error: { kind: 'NO_POSITION' } });
    expect((await sell()).json.error.code).toBe('NO_POSITION');
    for (const over of [{ fractionBps: 0 }, { fractionBps: 10001 }, { tokens: [] }]) expect((await sell(over)).status).toBe(400);
  });

  it('reports a sale the same way as a purchase', async () => {
    sale.get.mockResolvedValue({ ok: true, intent: intent({ status: 'AWAITING_SIGNATURE' }) });
    sale.update.mockImplementation(async (_: unknown, u: { to: string; steps: unknown }) => intent({ status: u.to, steps: u.steps }));
    sale.verify.mockImplementation(async () => ({ ok: true, value: intent({ status: 'COMPLETED', steps: [step({ txHash: HASH })] }) }));
    expect((await report(SALE, HASH)).json).toMatchObject({ side: 'SELL', status: 'COMPLETED', txHash: HASH });
    expect(sale.update.mock.calls[0][1]).toMatchObject({ from: 'AWAITING_SIGNATURE', to: 'SUBMITTED', steps: [{ status: 'SUBMITTED', txHash: HASH }] });
  });
});

describe('SDK client against these routes', () => {
  let tamper: (json: Record<string, never> & { [k: string]: any }) => void;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const r = new Request(url, init);
    const [, , , kind, id, action] = new URL(url).pathname.split('/');
    const route = kind === 'auth' ? (id === 'token' ? tokenRoute : requestRoute) : kind === 'orders' ? (init.method === 'POST' ? reportRoute : orderRoute) : action === 'buy' ? buyRoute : action === 'sell' ? sellRoute : action === 'quote' ? quoteRoute : getRoute;
    const res = await route(r, ctx(id));
    const json = await res.json();
    if (res.ok) tamper(json);
    return Response.json(json, { status: res.status });
  }) as unknown as typeof fetch;
  const api = createBagApi({ baseUrl: 'https://bag.test/', fetch: fetchImpl });
  let order: { session: ApiSession; payToken: string; amountRaw: bigint };
  beforeEach(() => {
    tamper = () => {};
    order = { session, payToken: USDC_ADDRESS, amountRaw: BigInt('100000000') };
  });

  it('buys what was shown, and surfaces refusals with their code', async () => {
    const basket = await api.getBasket(ID);
    expect((await api.buy(basket, order)).transaction.to).toBe(ROUTER);
    expect((await api.buy(basket, { ...order, payToken: NATIVE, amountRaw: BigInt('2000000000000000000') })).transaction.value).toBe('2000000000000000000');
    await expect(api.buy({ ...basket, version: 2 }, order)).rejects.toMatchObject({ name: 'BagApiError', status: 409, code: 'VERSION_CHANGED' });
  });

  it('signs in, buys and reports', async () => {
    const asked = await api.requestSignIn(WALLET);
    const signed = await api.signIn(asked, await SIGNER.signMessage({ message: asked.message }));
    const bought = await api.buy(await api.getBasket(ID), { ...order, session: signed });
    expect((await api.reportTransaction(signed, bought.orderId, HASH)).status).toBe('CONFIRMING');
    expect((await api.getOrder(signed, bought.orderId)).txHash).toBe(HASH);
  });

  it('never hands out another text to sign', async () => {
    for (const change of [(j: any) => (j.message = 'I agree to transfer'), (j: any) => (j.message = j.message.replace(WALLET, ROUTER))]) {
      tamper = change;
      await expect(api.requestSignIn(WALLET)).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
    }
  });

  it('does not trust the server: a changed answer is refused', async () => {
    const basket = await api.getBasket(ID);
    const cases: [(j: any) => void, string][] = [
      [(j) => (j.approvals[0].amountRaw = '100000001'), 'APPROVAL_INVALID'],
      [(j) => (j.approvals[0].token = A), 'APPROVAL_INVALID'],
      [(j) => j.approvals.push(j.approvals[0]), 'APPROVAL_INVALID'],
      [(j) => (j.spendRaw = '100000001'), 'PROVIDER_RESPONSE_INVALID'],
      [(j) => (j.transaction.value = '1'), 'PROVIDER_RESPONSE_INVALID'],
      [(j) => (j.transaction.from = ROUTER), 'PROVIDER_RESPONSE_INVALID'],
      [(j) => (j.transaction.chainId = 1), 'CHAIN_MISMATCH'],
      [(j) => (j.legs[0].minOutRaw = '0'), 'OUTPUT_INVALID'],
      [(j) => (j.legs[0].address = ROUTER), 'OUTPUT_INVALID'],
      [(j) => (j.version = 4), 'PROVIDER_RESPONSE_INVALID'],
    ];
    for (const [change, code] of cases) {
      tamper = change;
      await expect(api.buy(basket, order), change.toString()).rejects.toMatchObject({ code });
    }
  });
});
