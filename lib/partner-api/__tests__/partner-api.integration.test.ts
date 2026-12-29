import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { ROBINHOOD_REWARD_TOKEN } from '@/lib/config/robinhood-chain';
import { createTestDatabase, createDraftBag, validRecipeInput, type TestDatabase } from '@/lib/server/__tests__/integration/pg-harness';
import { newWallet, position } from '@/lib/server/__tests__/integration/economics-harness';

// -----------------------------------------------------------------------------
// Another wallet buys and sells a fee-bearing basket through /api/v1 on a real
// PostgreSQL with the production accounting: sign in, buy, report, sell half,
// report. Only the chain, the price feed and the routing provider are doubles.
// The wallet's balances follow the trades, so a sale is sized from what is there.
// -----------------------------------------------------------------------------

// Throwaway keys generated for this test only; they control nothing.
const BUYER = privateKeyToAccount(`0x${'55'.repeat(32)}`);
const ATTESTOR_KEY = `0x${'22'.repeat(32)}`;
const USDG = ROBINHOOD_REWARD_TOKEN.address.toLowerCase();
const BTC = '0x11111111111111111111111111111111111111aa';
const ETH = '0x22222222222222222222222222222222222222bb';
const PROXY = '0xad834B4de0295622A4042a3CaA62cE5B961578e7';
const SETTLEMENT = '0x00000000000000000000000000000000000005e1';
const E18 = BigInt('1000000000000000000');
const usd = (n: number) => BigInt(n) * BigInt(1_000_000);

const chain = vi.hoisted(() => ({
  balances: new Map<string, bigint>(),
  prices: new Map<string, number>(),
  /** What the "mined" transaction moved, per hash. */
  mined: new Map<string, { sent: Record<string, string>; received: Record<string, string> }>(),
  settle: null as null | Record<string, any>,
  settled: null as null | Record<string, unknown>,
}));
let db: TestDatabase;

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }) }));
vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => true, supabaseAdmin: () => db.client }));
vi.mock('@/lib/server/stock-token-guard', () => ({ checkStockTokensForPurchase: async () => ({ ok: true }) }));
// The registry is read with a filter the test database client does not have.
vi.mock('@/lib/server/asset-repo', () => {
  const row = (address: string, symbol: string, decimals: number) => ({ id: symbol, chain: 'robinhood', address, symbol, decimals, name: symbol, status: 'VERIFIED', assetType: 'crypto', createdAt: '', updatedAt: '' });
  const rows = () => [row(USDG, 'USDG', 6), row(BTC, 'BTC', 18), row(ETH, 'ETH', 18)];
  return {
    listAssets: async () => rows(),
    getAssetsByIdentities: async (_: unknown, ids: { address: string }[]) => rows().filter((r) => ids.some((i) => i.address.toLowerCase() === r.address)),
    getVerifiedIdentityKeys: async (_: unknown, ids: { chain: string; address: string }[]) => new Set(ids.map((i) => `${i.chain}:${i.address.toLowerCase()}`)),
  };
});
vi.mock('@/lib/server/wallet-balances', () => ({ readBalancesAtBlock: async (_c: unknown, _o: string, assets: { address: string }[]) => assets.map((a) => chain.balances.get(a.address.toLowerCase()) ?? BigInt(0)) }));
vi.mock('@/lib/blockchain/rpc/clients', () => {
  const client = {
    getChainId: async () => 46630,
    getBlockNumber: async () => BigInt(100),
    readContract: async (r: { address: string; functionName: string }) => (r.functionName === 'balanceOf' ? (chain.balances.get(r.address.toLowerCase()) ?? BigInt(0)) : false),
  };
  return { getChainPublicClient: () => client, hasRpcEndpoint: () => true };
});
vi.mock('@/lib/blockchain/robinhood-public-client', () => ({ getRobinhoodPublicClient: () => ({ readContract: async () => false }) }));
vi.mock('@/lib/server/price-provider', () => {
  const provider = { getPrice: async (asset: { chain: string; address: string }) => ({ asset, price: String(chain.prices.get(asset.address.toLowerCase())), quoteCurrency: 'USD', source: 'test', asOf: new Date().toISOString() }) };
  return { getPriceProvider: () => provider, getDisplayPriceProvider: () => provider };
});
vi.mock('@/lib/blockchain/composer-status', () => ({
  trackComposerTransaction: async ({ txHash }: { txHash: string }) => {
    const tx = chain.mined.get(txHash);
    return tx ? { kind: 'DONE', receivedAmountsByAddress: tx.received, sentAmountsByAddress: tx.sent } : { kind: 'PENDING' };
  },
}));
vi.mock('@/lib/blockchain/redeem-settlement-event', () => ({ readSettlementResult: async () => chain.settled }));

const port = (value: bigint, token: string) => ({ resource: { kind: 'erc20', token }, amount: { estimate: { value }, minimum: { value: (value * BigInt(99)) / BigInt(100) } } });
/** USDG (6 decimals) that `raw` of an 18-decimal token is worth at the test price. */
const worth = (token: string, raw: bigint) => (raw * usd(chain.prices.get(token.toLowerCase())!)) / E18;
vi.mock('@/lib/blockchain/lifi-composer-adapter', async (orig) => ({
  ...(await orig<object>()),
  buildComposerPurchase: async (r: { inputTokenAddress: string; inputAmountRaw: string; legs: { address: string; weightBps: number }[] }) => ({
    userProxy: PROXY,
    transactionRequest: { to: PROXY, data: '0x12345678', value: '0', chainId: 46630 },
    approvals: [{ token: r.inputTokenAddress, spender: PROXY, amountRaw: r.inputAmountRaw }],
    outputs: Object.fromEntries(
      r.legs.map((l, i) => [`swap_${i}.amountOut`, port((((BigInt(r.inputAmountRaw) * BigInt(l.weightBps)) / BigInt(10000)) * E18) / usd(chain.prices.get(l.address.toLowerCase())!), l.address)])
    ),
    priceImpact: null, gasLimitRaw: null, fees: [],
  }),
  buildComposerSweep: async (r: { inputs: { address: string; amountRaw: string }[] }) => ({
    userProxy: PROXY,
    transactionRequest: { to: PROXY, data: '0x12345678', value: '0', chainId: 46630 },
    approvals: [],
    outputs: Object.fromEntries(r.inputs.map((x, i) => [`sweep_${i}.amountOut`, port(worth(x.address, BigInt(x.amountRaw)), USDG)])),
    kept: r.inputs,
  }),
  buildComposerSettlementRedeem: async (r: { inputs: { address: string; amountRaw: string }[]; settle: Record<string, unknown> }) => {
    chain.settle = r.settle;
    return {
      userProxy: PROXY,
      transactionRequest: { to: PROXY, data: `0xdeadbeef${SETTLEMENT.slice(2)}`, value: '0', chainId: 46630 },
      approvals: r.inputs.map((x) => ({ token: x.address, spender: PROXY, amountRaw: x.amountRaw })),
      outputs: {},
    };
  },
}));
// A fee-paying sale is first quoted per asset; those quotes come from the provider's API.
vi.mock('@lifi/sdk', async (orig) => ({
  ...(await orig<object>()),
  getQuote: async (_c: unknown, q: { fromToken: string; fromAmount: string }) => {
    const out = worth(q.fromToken, BigInt(q.fromAmount));
    return { tool: 'test', action: { fromToken: undefined, toToken: { decimals: 6 } }, estimate: { toAmount: out.toString(), toAmountMin: ((out * BigInt(99)) / BigInt(100)).toString() } };
  },
}));

const routes = {
  request: (await import('@/app/api/v1/auth/request/route')).POST,
  token: (await import('@/app/api/v1/auth/token/route')).POST,
  buy: (await import('@/app/api/v1/baskets/[id]/buy/route')).POST,
  sell: (await import('@/app/api/v1/baskets/[id]/sell/route')).POST,
  report: (await import('@/app/api/v1/orders/[id]/route')).POST,
  order: (await import('@/app/api/v1/orders/[id]/route')).GET,
};
let bearer = '';
async function call(route: (typeof routes)[keyof typeof routes], body?: object, id = '') {
  const res = await route(
    new Request('https://bag.test/api/v1/x', { method: body ? 'POST' : 'GET', headers: { 'x-nf-client-connection-ip': '9.9.9.9', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    { params: Promise.resolve({ id }) }
  );
  const json = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(json)}`);
  return json;
}
const mine = (hash: string, sent: Record<string, bigint>, received: Record<string, bigint>) => {
  for (const [t, v] of Object.entries(sent)) chain.balances.set(t, (chain.balances.get(t) ?? BigInt(0)) - v);
  for (const [t, v] of Object.entries(received)) chain.balances.set(t, (chain.balances.get(t) ?? BigInt(0)) + v);
  const text = (r: Record<string, bigint>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.toString()]));
  chain.mined.set(hash, { sent: text(sent), received: text(received) });
};
const holdings = async (userId: string, bagId: string) =>
  Object.fromEntries((await db.admin.query('select address, quantity_raw from bag_investor_holdings where user_id = $1 and bag_id = $2', [userId, bagId])).rows.map((r) => [r.address.toLowerCase(), r.quantity_raw]));

beforeAll(async () => {
  vi.stubEnv('BAG_PARTNER_API_ENABLED', 'true');
  vi.stubEnv('SESSION_SECRET', 'x'.repeat(48));
  vi.stubEnv('APP_ORIGIN', 'https://bag.test');
  vi.stubEnv('LIFI_API_KEY', 'test-key');
  vi.stubEnv('REDEEM_SETTLEMENT_ADDRESS_TESTNET', SETTLEMENT);
  vi.stubEnv('REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY', ATTESTOR_KEY);
  vi.stubEnv('BAG_EXECUTION_COMPILER_ENABLED', '');
  db = await createTestDatabase({ mode: 'fresh' });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db?.drop();
});

describe('a fee-bearing basket bought and sold through the partner API (real PostgreSQL)', () => {
  it('books the purchase, locks the creator fee, and books the sale with the fee the contract paid', async () => {
    const creator = await newWallet(db);
    const { bag } = await createDraftBag(db, creator.userId, validRecipeInput({ performanceFeeBps: 1000 }));
    await db.admin.query(`update bags set status = 'ACTIVE' where id = $1`, [bag.id]);
    chain.prices = new Map([[USDG, 1], [BTC, 100], [ETH, 10]]);
    chain.balances = new Map([[USDG, usd(1000)]]);

    // Sign in.
    const asked = await call(routes.request, { account: BUYER.address });
    bearer = (await call(routes.token, { account: BUYER.address, nonce: asked.nonce, signature: await BUYER.signMessage({ message: asked.message }) })).token;

    // Buy 1000 USDG: 60% BTC at 100, 40% ETH at 10.
    const buy = await call(routes.buy, { payToken: USDG, amountRaw: usd(1000).toString(), version: 1 }, bag.id);
    expect(buy).toMatchObject({ spendRaw: '1000000000', transaction: { from: BUYER.address, chainId: 46630 } });
    const buyer = (await db.admin.query('select id from users where wallet_address = $1', [BUYER.address.toLowerCase()])).rows[0].id as string;
    expect(await position(db, buyer, bag.id)).toBeUndefined(); // nothing is booked before the chain confirms

    const buyHash = `0x${'a1'.repeat(32)}`;
    expect((await call(routes.report, { txHash: buyHash }, buy.orderId)).status).toBe('CONFIRMING');
    mine(buyHash, { [USDG]: usd(1000) }, { [BTC]: BigInt(6) * E18, [ETH]: BigInt(40) * E18 });
    expect((await call(routes.order, undefined, buy.orderId)).status).toBe('COMPLETED');
    expect(await holdings(buyer, bag.id)).toEqual({ [BTC]: (BigInt(6) * E18).toString(), [ETH]: (BigInt(40) * E18).toString() });
    expect(Number((await position(db, buyer, bag.id))!.cost_basis_quote)).toBe(1000);
    expect((await db.admin.query('select performance_fee_bps_locked as bps from bags where id = $1', [bag.id])).rows[0].bps).toBe(1000);
    // Asking again books nothing twice.
    await call(routes.order, undefined, buy.orderId);
    expect(Number((await position(db, buyer, bag.id))!.cost_basis_quote)).toBe(1000);

    // Prices rise by half; half of the holding is worth 750 and cost 500, so 10% of the 250 gain is 25.
    chain.prices = new Map([[USDG, 1], [BTC, 150], [ETH, 15]]);
    const sell = await call(routes.sell, { receiveToken: USDG, fractionBps: 5000 }, bag.id);
    expect(sell).toMatchObject({ performanceFee: { rateBps: 1000, expectedRaw: usd(25).toString() }, expectedOutRaw: usd(725).toString() });
    expect(BigInt(sell.minOutRaw)).toBeGreaterThan(usd(717));
    expect(chain.settle).toMatchObject({ creator: expect.stringMatching(new RegExp(creator.wallet, 'i')), consumedBasis: usd(500), feeRateBps: BigInt(1000) });

    const sellHash = `0x${'b2'.repeat(32)}`;
    mine(sellHash, { [BTC]: BigInt(3) * E18, [ETH]: BigInt(20) * E18 }, { [USDG]: usd(725) });
    const s = chain.settle!;
    chain.settled = {
      txHash: sellHash, blockNumber: '101', logIndex: '1', redemptionId: s.redemptionId, user: s.user, creator: s.creator, executor: s.executor, contextHash: s.contextHash,
      received: usd(750).toString(), feeBase: usd(250).toString(), fee: usd(25).toString(), userProceeds: usd(725).toString(), royalty: '0', rootCreator: null,
    };
    expect(await call(routes.report, { txHash: sellHash }, sell.orderId)).toMatchObject({ side: 'SELL', status: 'COMPLETED', txHash: sellHash });
    expect(await holdings(buyer, bag.id)).toEqual({ [BTC]: (BigInt(3) * E18).toString(), [ETH]: (BigInt(20) * E18).toString() });
    const fee = (await db.admin.query(`select settlement_plan -> 'result' ->> 'fee' as fee from redeem_intents where id = $1`, [sell.orderId])).rows[0].fee;
    expect(fee).toBe(usd(25).toString());
    const ledger = (await db.admin.query('select kind, quote from ledger_events where user_id = $1 and bag_id = $2', [buyer, bag.id])).rows as { kind: string; quote: Record<string, string> }[];
    expect(ledger.map((e) => e.kind).sort()).toEqual(['FEE_CHARGED', 'PURCHASE_FILL', 'REDEEM_FILL']);
    expect((await db.service.query('select * from ledger_projection_mismatches()')).rows).toEqual([]);
  });
});
