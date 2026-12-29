import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A redemption is ONE Composer transaction or it is refused. A sale that owes a performance fee is quoted here and
// signed later, through the settlement contract, so its transaction is not kept.

const USDG = '0x7e955252e15c84f5768b83c41a71f9eba181802f';
const MSFT = '0x00000000000000000000000000000000000000a1';
const WALLET = '0x1111111111111111111111111111111111111111';

const THIN = '0x00000000000000000000000000000000000000b2';
const holding = (address: string) => ({ chain: 'robinhood', address, decimals: 18, quantityRaw: '1000', sellableRaw: '1000' });
let holdings = [holding(MSFT)];

const bagMock = vi.fn();
const versionMock = vi.fn();
const insertMock = vi.fn();
const composerMock = vi.fn();

vi.mock('@/lib/server/rebalance-execution', () => ({ hasOpenRebalance: async () => null }));
vi.mock('@/lib/server/bag-repo', () => ({ getBagById: (...a: unknown[]) => bagMock(...a), getCurrentBagVersion: (...a: unknown[]) => versionMock(...a) }));
vi.mock('@/lib/server/redeem-intent-repo', () => ({
  createRedeemIntent: (...a: unknown[]) => insertMock(...a),
  findActiveRedeemIntentForBag: async () => null,
  listLiveSettlementAttestations: async () => [],
  getRedeemIntentForUser: vi.fn(),
  updateRedeemIntentStatus: vi.fn(),
  updateRedeemIntentSteps: vi.fn(),
  markRedeemAccountingApplied: vi.fn(),
  markRedeemReconciliationApplied: vi.fn(),
}));
vi.mock('@/lib/server/asset-repo', () => ({
  listAssets: async () => [
    { id: 'usdg', chain: 'robinhood', address: USDG, symbol: 'USDG', decimals: 6, status: 'VERIFIED' },
    { id: 'msft', chain: 'robinhood', address: MSFT, symbol: 'MSFT', decimals: 18, status: 'VERIFIED' },
  ],
}));
// The test's settlement token is the asset called USDG (counted 1:1, no price lookup).
vi.mock('@/lib/server/payment-assets', () => ({
  paymentAssetsFor: (assets: { symbol: string }[]) => assets.filter((a) => a.symbol === 'USDG'),
  redeemOutputAssetsFor: (assets: { symbol: string }[]) => assets.filter((a) => a.symbol === 'USDG'),
  isSettlementToken: () => true,
}));
vi.mock('@/lib/server/bag-nav', () => ({ getBagNavSafe: async () => ({ ok: true, nav: {} }) }));
vi.mock('@/lib/server/bag-share-state-repo', () => ({ getShareSupply: async () => ({ shareDecimals: 18 }) }));
vi.mock('@/lib/server/bag-investor-position-repo', () => ({ getInvestorPosition: async () => ({ sharesRaw: '10', shareDecimals: 18 }) }));
vi.mock('@/lib/server/position-valuation', () => ({
  observeUserHoldings: async () => ({ rows: [{ bagId: 'bag_1' }] }),
  sellableHoldingsForBag: () => holdings,
}));
vi.mock('@/lib/blockchain/rpc/clients', () => ({ getChainPublicClient: () => ({}) }));
vi.mock('@/lib/server/price-provider', () => ({ getPriceProvider: () => ({}) }));
vi.mock('@/lib/domain/basket-protocol/shares/shares', async (orig) => ({
  ...(await orig<object>()),
  getRedeemQuote: () => ({ sharesRaw: '10', shareDecimals: 18, sharePrice: '1', grossValue: '10' }),
}));
vi.mock('@/lib/server/redeem-composer', async (orig) => ({ ...(await orig<object>()), buildRedeemComposer: (...a: unknown[]) => composerMock(...a) }));

const unsellableMock = vi.fn();
vi.mock('@/lib/bag-composer/compose', async (orig) => ({ ...(await orig<object>()), findUnsellable: (...a: unknown[]) => unsellableMock(...a) }));

const { createRedeemIntentForUser } = await import('../redeem-execution');

const COMPOSER_TX = { to: '0xabc', data: '0x01', value: '0', chainId: 46630, approvals: [] };
const COMPOSER_STEPS = [{ stepIndex: 0, action: 'SWAP', status: 'PENDING' }];

const create = () =>
  createRedeemIntentForUser({ admin: {} as never, session: { userId: 'investor', walletAddress: WALLET } as never, bagId: 'bag_1', fractionBps: 10_000, outputAssetId: 'usdg' });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('REDEEM_FEE_ROUTER_ADDRESS_TESTNET', '');
  bagMock.mockResolvedValue({ id: 'bag_1', chain: 'robinhood', creatorId: 'creator', performanceFeeBpsLocked: null });
  versionMock.mockResolvedValue({ recipe: { performanceFeeBps: 0 } });
  composerMock.mockResolvedValue({ steps: COMPOSER_STEPS, composerTransaction: COMPOSER_TX });
  insertMock.mockImplementation(async (_a: unknown, input: Record<string, unknown>) => ({ id: 'r1', ...input }));
});
afterEach(() => vi.unstubAllEnvs());

describe('createRedeemIntentForUser — one-transaction sale', () => {
  it('no fee owed: one Composer transaction, stored with the intent', async () => {
    const outcome = await create();
    expect(outcome.ok).toBe(true);
    expect(composerMock.mock.calls[0][0]).toMatchObject({ walletAddress: WALLET, outputAsset: { chain: 'robinhood', address: USDG }, outputDecimals: 6 });
    expect(insertMock.mock.calls[0][1]).toMatchObject({ steps: COMPOSER_STEPS, composerTransaction: COMPOSER_TX, status: 'READY' });
  });

  it('a performance fee owed: quoted, but the transaction is not kept (it would skip the fee)', async () => {
    versionMock.mockResolvedValue({ recipe: { performanceFeeBps: 1000 } });
    expect((await create()).ok).toBe(true);
    expect(insertMock.mock.calls[0][1]).toMatchObject({ steps: COMPOSER_STEPS, status: 'READY' });
    expect(insertMock.mock.calls[0][1].composerTransaction).toBeUndefined();
  });

  it("the creator's own Bag never owes a fee: one transaction even with a fee set", async () => {
    bagMock.mockResolvedValue({ id: 'bag_1', chain: 'robinhood', creatorId: 'investor', performanceFeeBpsLocked: 1000 });
    await create();
    expect(composerMock).toHaveBeenCalled();
  });

  it('a configured RedeemFeeRouter does not stop a free sale from being one transaction (it only settles fees)', async () => {
    vi.stubEnv('REDEEM_FEE_ROUTER_ADDRESS_TESTNET', '0x00000000000000000000000000000000000000ff');
    await create();
    expect(composerMock).toHaveBeenCalledTimes(1);
  });

  it('no route in one transaction: refused with a clear message, and only a FAILED record is stored', async () => {
    composerMock.mockResolvedValue(null);
    expect(await create()).toMatchObject({ ok: false, error: { kind: 'QUOTE_FAILED', failureCode: 'UNSUPPORTED_ROUTE', message: expect.stringMatching(/USDG is not available.*stay in your wallet/) } });
    expect(insertMock.mock.calls[0][1]).toMatchObject({ status: 'FAILED', steps: [{ action: 'SWAP', status: 'FAILED' }] });
  });
});

describe('createRedeemIntentForUser — on BAG’s own engine', () => {
  beforeEach(() => {
    vi.stubEnv('BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET', '0x00000000000000000000000000000000000c0de0');
    holdings = [holding(MSFT), holding(THIN)];
    unsellableMock.mockResolvedValue([]);
  });
  afterEach(() => {
    holdings = [holding(MSFT)];
  });
  const soldAddresses = () => (composerMock.mock.calls[0][0] as { steps: { route: { inputAsset: { address: string } } }[] }).steps.map((s) => s.route.inputAsset.address);

  it('sells the rest when one token cannot be sold, and says which one stays', async () => {
    unsellableMock.mockResolvedValue([{ index: 1, symbol: 'THIN', reason: 'no pool can take it' }]);
    const outcome = await create();
    expect(soldAddresses()).toEqual([MSFT]);
    expect(outcome).toMatchObject({ ok: true, value: { status: 'READY', leftInWallet: [{ symbol: 'THIN', reason: 'no pool can take it' }] } });
    expect(insertMock.mock.calls[0][1]).not.toHaveProperty('leftInWallet');
  });

  it('refuses, by name, when nothing can be sold, and stores no sale', async () => {
    unsellableMock.mockResolvedValue([0, 1].map((index) => ({ index, symbol: `T${index}`, reason: 'no pool can take it' })));
    expect(await create()).toMatchObject({ ok: false, error: { kind: 'QUOTE_FAILED', failureCode: 'UNSUPPORTED_ROUTE', message: expect.stringMatching(/T0.*T1.*stay in your wallet/) } });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('quotes a fee-paying sale itself, at the settlement limit, and keeps no transaction the fee could be skipped with', async () => {
    versionMock.mockResolvedValue({ recipe: { performanceFeeBps: 1000 } });
    const outcome = await create();
    expect(outcome).toMatchObject({ ok: true, value: { status: 'READY', steps: COMPOSER_STEPS } });
    expect(insertMock.mock.calls[0][1]).not.toHaveProperty('composerTransaction');
    expect(unsellableMock.mock.calls[0][3]).toBe(500);
  });
});
