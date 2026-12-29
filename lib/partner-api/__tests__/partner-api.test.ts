import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REBALANCE_RULE } from '@/types/basket-protocol';

// The routes end to end, with the database, the chain and the engine's HTTP mocked.
// Allocation, preparation, limits, checks and response shapes are the real code.

const db = vi.hoisted(() => ({ bag: vi.fn(), current: vi.fn(), versions: vi.fn(), list: vi.fn(), byIds: vi.fn(), limit: vi.fn() }));
const engine = vi.hoisted(() => ({ buy: vi.fn(), sweep: vi.fn(), quote: vi.fn() }));
const chain = vi.hoisted(() => ({ getBalance: vi.fn(), readContract: vi.fn() }));

vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => true, supabaseAdmin: () => ({}) }));
vi.mock('@/lib/server/bag-repo', () => ({ getBagById: db.bag, getCurrentBagVersion: db.current, getBagVersions: db.versions, listBags: db.list, getBagVersionsByIds: db.byIds }));
vi.mock('@/lib/server/rate-limit', async (orig) => ({ ...(await orig<object>()), checkRateLimit: db.limit }));
vi.mock('@/lib/server/asset-repo', () => ({
  listAssets: async () => [USDC, asset(A, 'AAA'), asset(B, 'BBB')],
  getAssetsByIdentities: async () => [asset(A, 'AAA')],
  getVerifiedIdentityKeys: async (_: unknown, ids: { chain: string; address: string }[]) => new Set(ids.map((i) => `${i.chain}:${i.address.toLowerCase()}`)),
}));
vi.mock('@/lib/server/stock-token-guard', () => ({ checkStockTokensForPurchase: async () => ({ ok: true }) }));
vi.mock('@/lib/server/bag-nav', () => ({ getBagNavSafe: async () => ({ ok: false, asset: {}, cause: 'x' }), getBagAssetHoldings: async () => [], priceHoldingsIndividually: async () => ({ prices: new Map(), failures: [] }) }));
vi.mock('@/lib/server/bag-share-state-repo', () => ({ getShareSupply: async () => ({ bagId: ID, totalSharesRaw: '0', shareDecimals: 18, updatedAt: '' }) }));
vi.mock('@/lib/server/payment-value', () => ({ valuePayment: async (_: unknown, amount: string) => ({ quoteAmount: amount, inputUsdPrice: '1' }) }));
vi.mock('@/lib/blockchain/rpc/clients', () => ({ getChainPublicClient: () => chain }));
vi.mock('@/lib/blockchain/lifi-composer-adapter', async (orig) => ({ ...(await orig<object>()), buildComposerPurchase: engine.buy, buildComposerSweep: engine.sweep }));
vi.mock('@/lib/blockchain/lifi-execution-adapter', async (orig) => ({ ...(await orig<object>()), liFiExecutionAdapter: { quoteExecutionPlan: engine.quote } }));

const ID = '11111111-1111-4111-8111-111111111111';
const USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NATIVE = '0x0000000000000000000000000000000000000000';
const A = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
const B = '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB';
const WALLET = '0x1111111111111111111111111111111111111111';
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
    transactionRequest: { to: ROUTER, data: '0x12345678', value: native ? r.inputAmountRaw : '0', chainId: 8453 },
    approvals: native ? [] : [{ token: r.inputTokenAddress, spender: ROUTER, amountRaw: r.inputAmountRaw }],
    outputs: Object.fromEntries(r.legs.map((l, i) => [`swap_${i}.amountOut`, port(BigInt(l.weightBps), BigInt(l.weightBps - 100), l.address)])),
    priceImpact: { impactBps: 12, inputValueUsd: null, outputValueUsd: null, unpricedInputs: [], unpricedOutputs: [] },
    userProxy: ROUTER, gasLimitRaw: null, fees: [],
    ...over,
  };
}

import { GET as listRoute, OPTIONS } from '@/app/api/v1/baskets/route';
import { GET as getRoute } from '@/app/api/v1/baskets/[id]/route';
import { POST as quoteRoute } from '@/app/api/v1/baskets/[id]/quote/route';
import { POST as buyRoute } from '@/app/api/v1/baskets/[id]/buy/route';
import { POST as sellRoute } from '@/app/api/v1/baskets/[id]/sell/route';
import { GET as openApiRoute } from '@/app/api/v1/openapi.json/route';
import { partnerApiOpenApi } from '../openapi';
import { composeError } from '@/lib/blockchain/__tests__/composer-fixtures';
import { createBagApi } from '@/packages/bag-sdk/src/adapters/api';

const ctx = (id = ID) => ({ params: Promise.resolve({ id }) });
const req = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://bag.test/api/v1${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-nf-client-connection-ip': '9.9.9.9', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
const buyBody = (over = {}) => ({ account: WALLET, payToken: USDC_ADDRESS, amountRaw: '100000000', version: 3, ...over });
const sellBody = (over = {}) => ({ account: WALLET, receiveToken: USDC_ADDRESS, tokens: [{ address: A, amountRaw: '500' }], ...over });
const buy = async (over = {}) => read(await buyRoute(req('/x', buyBody(over)), ctx()));
const sell = async (over = {}) => read(await sellRoute(req('/x', sellBody(over)), ctx()));
const read = async (res: Response) => ({ status: res.status, json: await res.json(), headers: res.headers });

const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(partnerApiOpenApi, 'api');
function expectShape(name: string, value: unknown) {
  const ok = ajv.validate({ $ref: `api#/components/schemas/${name}` }, value);
  expect(ok, JSON.stringify(ajv.errors)).toBe(true);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('BAG_PARTNER_API_ENABLED', 'true');
  vi.stubEnv('LIFI_API_KEY', 'secret-engine-key');
  vi.stubEnv('BAG_PARTNER_API_KEYS', `acme:${createHash('sha256').update('acme-key').digest('hex')}`);
  db.bag.mockResolvedValue(bag());
  db.current.mockResolvedValue(version());
  db.versions.mockResolvedValue([version()]);
  db.limit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  chain.getBalance.mockResolvedValue(BigInt('1' + '0'.repeat(20)));
  chain.readContract.mockResolvedValue(BigInt('1' + '0'.repeat(20)));
  engine.buy.mockImplementation(async (r: BuyRequest) => builtBuy(r));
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
    const bad = await read(await buyRoute(req('/x', buyBody(), { 'x-api-key': 'nope' }), ctx()));
    expect([bad.status, bad.json.error.code]).toEqual([401, 'INVALID_API_KEY']);
    db.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const limited = await buy();
    expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '17']);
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
    expect(json).toMatchObject({ chainId: 8453, version: 3, performanceFeeBps: 0, payTokens: [{ address: USDC_ADDRESS, native: false }, { address: NATIVE, native: true }] });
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
    expect(json.transaction).toEqual({ chainId: 8453, from: WALLET, to: ROUTER, data: '0x12345678', value: '0' });
    expect(json.approvals).toEqual([{ token: USDC_ADDRESS, spender: ROUTER, amountRaw: '100000000' }]);
    expect(engine.buy.mock.calls[0][0]).toMatchObject({ signerAddress: WALLET, inputAmountRaw: '100000000' });
  });

  it('native coin: no approval, the transaction carries the payment', async () => {
    const { json } = await buy({ payToken: NATIVE, amountRaw: '2000000000000000000' });
    expect([json.approvals, json.transaction.value]).toEqual([[], '2000000000000000000']);
  });

  it('never leaks the engine: no provider name, key or message', async () => {
    const answers = [JSON.stringify((await buy()).json)];
    engine.buy.mockRejectedValue(new Error('LI.FI Composer at composer.li.quest said no (secret-engine-key)'));
    const refused = await buy();
    expect([refused.status, refused.json.error.code]).toEqual([422, 'NO_ROUTE']);
    vi.stubEnv('LIFI_API_KEY', '');
    const off = await buy();
    expect([off.status, off.json.error.code]).toEqual([503, 'TEMPORARILY_UNAVAILABLE']);
    for (const text of [...answers, JSON.stringify(refused.json), JSON.stringify(off.json)]) expect(text).not.toMatch(/li\.?fi|composer|li\.quest|secret/i);
  });

  it('reports a high price impact, and passes on what the user accepted', async () => {
    engine.buy.mockRejectedValueOnce(await composeError('price_impact_exceeded', 'Price impact 820 bps exceeds maximum 500 bps (input: $10.00, output: $9.18)'));
    expect((await buy()).json.error).toMatchObject({ code: 'PRICE_IMPACT_TOO_HIGH', details: { priceImpactBps: 820, limitBps: 500, maxAcceptableBps: 1500 } });
    expect(engine.buy.mock.calls[0][0]).not.toHaveProperty('maxPriceImpactBps');
    await buy({ acceptedPriceImpactBps: 820 });
    expect(engine.buy.mock.calls[1][0].maxPriceImpactBps).toBe(920);
  });

  it('refuses when the basket changed, before or during preparation', async () => {
    const before = await buy({ version: 2 });
    expect([before.status, before.json.error]).toMatchObject([409, { code: 'VERSION_CHANGED', details: { currentVersion: 3 } }]);
    db.current.mockResolvedValueOnce(version()).mockResolvedValue({ ...version(), version: 4 });
    expect((await buy()).json.error).toMatchObject({ code: 'VERSION_CHANGED', details: { currentVersion: 4 } });
    expect(engine.buy).not.toHaveBeenCalled();
  });

  it('refuses a built transaction that could take more than was asked, or has no minimum', async () => {
    const cases: [string, (r: BuyRequest) => unknown, string][] = [
      ['approval above the payment', (r) => builtBuy(r, { approvals: [{ token: USDC_ADDRESS, spender: ROUTER, amountRaw: '100000001' }] }), 'INTERNAL'],
      ['approval for another token', (r) => builtBuy(r, { approvals: [{ token: A, spender: ROUTER, amountRaw: '1' }] }), 'INTERNAL'],
      ['carries ETH', (r) => builtBuy(r, { transactionRequest: { to: ROUTER, data: '0x12345678', value: '1', chainId: 8453 } }), 'INTERNAL'],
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
    for (const over of [{ amountRaw: '1.5' }, { amountRaw: '0' }, { amountRaw: 5 }, { account: NATIVE }, { account: 'x' }, { version: undefined }, { acceptedPriceImpactBps: 1501 }, { extra: 1 }]) {
      expect((await buy(over)).status, JSON.stringify(over)).toBe(400);
    }
    expect((await buyRoute(req('/x', '{'), ctx())).status).toBe(400);
    expect((await buyRoute(req('/x', ' '.repeat(17000)), ctx())).status).toBe(413);
    expect((await buy({ payToken: B })).json.error.code).toBe('UNSUPPORTED_TOKEN');
    expect((await buy({ amountRaw: '10' })).json.error.code).toBe('AMOUNT_NOT_ACCEPTED'); // below the basket's minimum
  });
});

describe('sell', () => {
  beforeEach(() => {
    engine.sweep.mockImplementation(async (r: { inputs: { address: string; amountRaw: string }[] }) => ({
      ...builtBuy({ inputTokenAddress: NATIVE, inputAmountRaw: '0', legs: [] }),
      approvals: r.inputs.map((i) => ({ token: i.address, spender: ROUTER, amountRaw: i.amountRaw })),
      outputs: Object.fromEntries(r.inputs.map((_, i) => [`sweep_${i}.amountOut`, port(BigInt('90'), BigInt('80'), USDC_ADDRESS)])),
      kept: r.inputs,
    }));
  });

  it('returns one unsigned sale', async () => {
    const { status, json } = await sell();
    expect(status, JSON.stringify(json)).toBe(200);
    expectShape('Sell', json);
    expect(json).toMatchObject({ expectedOutRaw: '90', minOutRaw: '80', approvals: [{ token: A, amountRaw: '500' }], transaction: { from: WALLET, value: '0' } });
  });

  it('sends a fee-bearing basket to the BAG app instead of skipping the creator share', async () => {
    db.bag.mockResolvedValue(bag({ performanceFeeBpsLocked: 1000 }));
    const { status, json } = await sell();
    expect([status, json.error.code, json.error.details.performanceFeeBps]).toEqual([409, 'FEE_BEARING_SALE', 1000]);
    expect(engine.sweep).not.toHaveBeenCalled();
  });

  it('sells only assets the basket holds or once held', async () => {
    db.current.mockResolvedValue(version({ assets: [{ chain: 'base', address: B, symbol: 'BBB', decimals: 18, weightBps: 10000 }] }));
    expect((await sell()).status).toBe(200); // A was in version 3 of getBagVersions
    db.versions.mockResolvedValue([await db.current()]);
    expect((await sell()).json.error).toMatchObject({ code: 'UNSUPPORTED_TOKEN', details: { tokens: [A] } });
  });
});

describe('SDK client against these routes', () => {
  let tamper: (json: Record<string, never> & { [k: string]: any }) => void;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const r = new Request(url, init);
    const action = new URL(url).pathname.split('/')[5];
    const route = action === 'buy' ? buyRoute : action === 'sell' ? sellRoute : action === 'quote' ? quoteRoute : getRoute;
    const res = await route(r, ctx());
    const json = await res.json();
    if (res.ok) tamper(json);
    return Response.json(json, { status: res.status });
  }) as unknown as typeof fetch;
  const api = createBagApi({ baseUrl: 'https://bag.test/', fetch: fetchImpl });
  const order = { account: WALLET, payToken: USDC_ADDRESS, amountRaw: BigInt('100000000') };
  beforeEach(() => { tamper = () => {}; });

  it('buys what was shown, and surfaces refusals with their code', async () => {
    const basket = await api.getBasket(ID);
    expect((await api.buy(basket, order)).transaction.to).toBe(ROUTER);
    expect((await api.buy(basket, { ...order, payToken: NATIVE, amountRaw: BigInt('2000000000000000000') })).transaction.value).toBe('2000000000000000000');
    await expect(api.buy({ ...basket, version: 2 }, order)).rejects.toMatchObject({ name: 'BagApiError', status: 409, code: 'VERSION_CHANGED' });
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
