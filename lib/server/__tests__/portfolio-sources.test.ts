import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeAbiParameters, padHex, toEventSelector } from 'viem';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const valueMock = vi.fn();
const eventsMock = vi.fn();
const soldMock = vi.fn();
const settleMock = vi.fn();
const priceMock = vi.fn();
const aaveMock = vi.fn();
let client: unknown;

vi.mock('@/lib/blockchain/evm/config', () => ({ isEvmChainConfigured: (c: string) => c === 'robinhood' || c === 'base' }));
vi.mock('@/lib/server/aave-zap', () => ({ getAavePosition: () => aaveMock() }));
vi.mock('@/lib/blockchain/rpc/clients', () => ({ getChainPublicClient: () => client }));
vi.mock('@/lib/server/asset-repo', () => ({ listAssets: async () => [] }));
vi.mock('@/lib/server/bag-repo', () => ({ getBagById: async (_: unknown, id: string) => ({ id, name: `Bag ${id}`, symbol: id.toUpperCase(), chain: 'base' }) }));
vi.mock('@/lib/server/ledger-repo', () => ({ listAllLedgerEventsForPosition: (...a: unknown[]) => eventsMock(...a), listBagIdsWithSales: () => soldMock() }));
vi.mock('@/lib/server/position-valuation', () => ({ assetKey: (c: string, a: string) => `${c}:${a.toLowerCase()}`, valueUserPositions: () => valueMock() }));
vi.mock('@/lib/server/price-provider', () => ({ getDisplayPriceProvider: () => ({ getPrice: () => priceMock() }) }));
vi.mock('@/lib/server/purchase-execution', () => ({ settleUnsettledPurchasesForUser: () => settleMock() }));

const { loadEvmPortfolio } = await import('../portfolio/evm-source');
const { loadYieldPortfolio } = await import('../portfolio/yield-source');
const { loadStellarPortfolio, isStellarAddress } = await import('../portfolio/stellar-source');

const user = { userId: 'u', walletAddress: '0x1111111111111111111111111111111111111111' };
/** The aave_flows table: bag ids with a recorded deposit, or the database's error. */
const admin = (bagIds: string[] = [], error: unknown = null) => {
  const q = { select: () => q, eq: () => q, order: () => q, range: async () => ({ data: error ? null : bagIds.map((bag_id) => ({ bag_id })), error }) };
  return { from: () => q } as never;
};
const E18 = '1000000000000000000';
const buy = { seq: '1', kind: 'PURCHASE_FILL', legs: [{ chain: 'base', address: '0xa', deltaRaw: E18, costQuote: '100' }], quote: {} };
const sellAll = { seq: '2', kind: 'REDEEM_FILL', legs: [{ chain: 'base', address: '0xa', deltaRaw: `-${E18}`, proceedsQuote: '130' }], quote: {} };
const fee = { seq: '3', kind: 'FEE_CHARGED', legs: [], quote: { amountQuote: '3' } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  settleMock.mockResolvedValue(undefined);
  soldMock.mockResolvedValue([]);
  priceMock.mockResolvedValue({ price: '1' });
});

describe('EVM source', () => {
  it('lists open bags with per-asset cost, and fully sold ones with their result after fees', async () => {
    valueMock.mockResolvedValue(
      new Map([['open', {
        bagId: 'open', strategyExposureQuote: '120', observedWalletQuote: '120', effectivePositionQuote: '120', hasDrift: false, hasUnreadable: false,
        assets: [{ chain: 'base', address: '0xA', decimals: 18, trackedRaw: E18, price: '120', exposureQuote: '120', effectiveQuote: '120', status: 'IN_SYNC' }],
      }]])
    );
    soldMock.mockResolvedValue(['sold']);
    eventsMock.mockImplementation(async (_: unknown, _u: string, id: string) => (id === 'open' ? [buy] : [buy, sellAll, fee]));
    const r = await loadEvmPortfolio(admin(), user);
    expect(r.networks.map((n) => n.id)).toEqual(['robinhood', 'base']);
    expect(r.positions).toEqual([
      expect.objectContaining({ id: 'open', closed: false, networks: ['base'], costBasis: '100', exposure: '120', realizedPnl: '0', assets: [expect.objectContaining({ quantity: '1', costBasis: '100' })] }),
      expect.objectContaining({ id: 'sold', closed: true, networks: ['base'], value: null, realizedPnl: '27' }),
    ]);
  });

  describe('Aave interest', () => {
    const held = { bagId: 'open', strategyExposureQuote: '1', effectivePositionQuote: '1', assets: [{ chain: 'base', address: '0xA', decimals: 18, trackedRaw: E18, price: '1', exposureQuote: '1', effectiveQuote: '1', status: 'IN_SYNC' }] };
    const interest = async (db: never) => (await loadEvmPortfolio(db, user)).positions[0].interest;
    beforeEach(() => {
      valueMock.mockResolvedValue(new Map([['open', held]]));
      eventsMock.mockResolvedValue([buy]);
      priceMock.mockResolvedValue({ price: '3' });
    });

    it('is earned units at the current price', async () => {
      aaveMock.mockResolvedValue([{ address: '0xA', decimals: 6, earnedRaw: '500000' }, { address: '0xB', decimals: 18, earnedRaw: '0' }]);
      expect(await interest(admin(['open']))).toBe('1.5');
    });

    it('is zero, without asking the chain, for a bag never deposited or before the table exists', async () => {
      expect(await interest(admin(['another']))).toBe('0');
      expect(await interest(admin([], { code: 'PGRST205', message: 'no table' }))).toBe('0');
      expect(aaveMock).not.toHaveBeenCalled();
    });

    it('is unknown when it cannot be read', async () => {
      aaveMock.mockResolvedValue([{ address: '0xA', decimals: 6, earnedRaw: null }]);
      expect(await interest(admin(['open']))).toBeNull();
      aaveMock.mockRejectedValue(new Error('rpc'));
      expect(await interest(admin(['open']))).toBeNull();
      expect(await interest(admin([], { code: '57014', message: 'timeout' }))).toBeNull();
    });
  });

  it('a failure is reported on every configured network, never as an empty portfolio', async () => {
    valueMock.mockRejectedValue(new Error('db down'));
    const r = await loadEvmPortfolio(admin(), user);
    expect(r.positions).toEqual([]);
    expect(r.networks.map((n) => [n.id, n.status])).toEqual([['robinhood', 'ERROR'], ['base', 'ERROR']]);
  });
});

describe('yield source', () => {
  const vault = { chain: 'base' as const, address: '0x2222222222222222222222222222222222222222' as const, name: 'USDC vault', asset: { address: '0x3333333333333333333333333333333333333333' as const, symbol: 'USDC', decimals: 6 }, fromBlock: 1, shareDecimals: 18, protocol: '', curator: '', url: '', risks: [] };
  const chain = (over: { chainId?: number; shares?: bigint; deposits?: unknown[]; withdrawals?: unknown[]; logs?: () => Promise<never> }) => ({
    getChainId: async () => over.chainId ?? 84532,
    getBlockNumber: async () => BigInt(9),
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'balanceOf' ? over.shares ?? BigInt(100) : BigInt(105_000_000)),
    request: vi.fn(async () => (over.logs ? over.logs() : [...(over.deposits ?? []), ...(over.withdrawals ?? [])])),
  });
  const pad = (a: string) => padHex(a as `0x${string}`, { size: 32 });
  const data = (assets: number, shares: number) => encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [BigInt(assets), BigInt(shares)]);
  const deposit = (assets: number, shares: number) => ({
    topics: [toEventSelector('Deposit(address,address,uint256,uint256)'), pad('0x9'), pad(user.walletAddress)],
    data: data(assets, shares),
  });
  const withdrawal = (assets: number, shares: number, owner = user.walletAddress) => ({
    topics: [toEventSelector('Withdraw(address,address,address,uint256,uint256)'), pad('0x9'), pad(user.walletAddress), pad(owner)],
    data: data(assets, shares),
  });

  it('interest is value now + withdrawn − deposited', async () => {
    // Someone else's withdrawal paid to this wallet is not this wallet's.
    client = chain({ deposits: [deposit(150_000_000, 150)], withdrawals: [withdrawal(51_000_000, 50), withdrawal(7_000_000, 7, '0x4')] });
    expect((await loadYieldPortfolio(user, [vault])).yields).toEqual([expect.objectContaining({ network: 'base', value: '105', earned: '6' })]);
  });

  it('interest is unknown when events do not explain the shares, or cannot be read; the value still shows', async () => {
    client = chain({ deposits: [deposit(90_000_000, 90)] });
    expect((await loadYieldPortfolio(user, [vault])).yields[0]).toMatchObject({ value: '105', earned: null });
    client = chain({ logs: async () => { throw new Error('range too large'); } });
    expect((await loadYieldPortfolio(user, [vault])).yields[0]).toMatchObject({ value: '105', earned: null });
  });

  it('reads back only as far as needed to explain the shares', async () => {
    const c = chain({ deposits: [deposit(100_000_000, 100)] });
    client = { ...c, getBlockNumber: async () => BigInt(95_000_000) };
    expect((await loadYieldPortfolio({ walletAddress: user.walletAddress }, [vault])).yields[0].earned).toBe('5');
    expect(c.request).toHaveBeenCalledTimes(1);
  });

  it('a long history is read over several page loads, never all at once', async () => {
    const other = { walletAddress: '0x5555555555555555555555555555555555555555' };
    let calls = 0;
    // The deposit is ten spans back.
    const request = vi.fn(async () => (++calls === 10 ? [{ ...deposit(100_000_000, 100), topics: [deposit(1, 1).topics[0], pad('0x9'), pad(other.walletAddress)] }] : []));
    client = { ...chain({}), getBlockNumber: async () => BigInt(195_000_000), request };
    expect((await loadYieldPortfolio(other, [vault])).yields[0].earned).toBeNull();
    expect(request).toHaveBeenCalledTimes(8);
    expect((await loadYieldPortfolio(other, [vault])).yields[0].earned).toBe('5');
  });

  it('no shares: nothing listed. Wrong chain behind the RPC: an error, not a balance', async () => {
    client = chain({ shares: BigInt(0) });
    expect(await loadYieldPortfolio(user, [vault])).toEqual({ networks: [], positions: [], yields: [] });
    client = chain({ chainId: 1 });
    expect(await loadYieldPortfolio(user, [vault])).toMatchObject({ yields: [], networks: [{ id: 'base', status: 'ERROR' }] });
  });
});

describe('Stellar source', () => {
  const owner = Keypair.random().publicKey();
  const contract = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
  const [registry, composer, venue, cash, aapl] = [1, 2, 3, 4, 5].map(contract);
  const d = { rpcUrl: '', registry, composer, venue, cash, sinceLedger: 5000, tokens: [cash, aapl].map((address, i) => ({ address, symbol: ['tUSD', 'tAAPL'][i], decimals: 7 })) };
  const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
  const cursor = (ledger: number) => `${(BigInt(ledger) << BigInt(32)).toString()}-0`;
  const bought = {
    topic: [xdr.ScVal.scvSymbol('bag_bought'), new Address(owner).toScVal(), nativeToScVal(0, { type: 'u32' })],
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount_in'), val: i128(BigInt(1_000_000_000)) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('received'), val: xdr.ScVal.scvVec([i128(BigInt(500_000_000)), i128(BigInt(2_000_000))]) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token_in'), val: new Address(cash).toScVal() }),
    ]),
  };
  const server = (over: { oldest?: number; aaplBalance?: bigint; cashBalance?: bigint } = {}) => ({
    getHealth: async () => ({ oldestLedger: over.oldest ?? 100, latestLedger: 20_000 }),
    // Two pages: the first stops short of the latest ledger, as a real server's scan limit does.
    getEvents: vi.fn(async (q: { cursor?: string }) => (q.cursor ? { events: [], cursor: cursor(20_000) } : { events: [bought], cursor: cursor(15_000) })),
    simulateTransaction: async (tx: unknown) => ({ result: { retval: respond(tx, over.aaplBalance ?? BigInt(2_000_000), over.cashBalance ?? BigInt(9_000_000_000)) } }),
  });
  /** Answers by method name, found in the operation's own XDR. */
  function respond(tx: unknown, aaplBalance: bigint, cashBalance: bigint) {
    const raw = Buffer.from((tx as { toXDR: () => string }).toXDR(), 'base64');
    const has = (s: string) => raw.includes(Buffer.from(s));
    if (has('get_bag')) {
      const asset = (token: string) => nativeToScVal({ token: new Address(token), weight_bps: 5000 }, { type: { token: ['symbol'], weight_bps: ['symbol', 'u32'] } });
      return nativeToScVal({ name: 'Half Cash', assets: [asset(cash), asset(aapl)] }, { type: { name: ['symbol', 'string'], assets: ['symbol'] } });
    }
    if (has('quote')) return i128(BigInt(26_000_000)); // 0.01 tAAPL → 2.6 tUSD
    if (has('balance')) return i128(raw.includes(Buffer.alloc(32, 5)) ? aaplBalance : cashBalance);
    throw new Error('unexpected call');
  }

  it('builds a position from purchase events, balances and pool prices', async () => {
    const s = server();
    const r = await loadStellarPortfolio(owner, d, s as never);
    expect(s.getEvents).toHaveBeenCalledTimes(2);
    expect(r.networks).toEqual([{ id: 'stellar-testnet', name: 'Stellar testnet', status: 'OK' }]);
    // 50 tUSD kept + 0.2 tAAPL at 260 = 102, for 100 paid.
    expect(r.positions).toEqual([
      expect.objectContaining({ name: 'Half Cash', costBasis: '100', exposure: '102', value: '102', assets: [expect.objectContaining({ symbol: 'tUSD', costBasis: '50' }), expect.objectContaining({ symbol: 'tAAPL', price: '260', quantity: '0.2' })] }),
    ]);
  });

  it('a partly sold basket keeps the share of its cost that is still held, with an unknown result; lost history is said out loud', async () => {
    const r = await loadStellarPortfolio(owner, d, server({ aaplBalance: BigInt(1_000_000), oldest: 9000 }) as never);
    // Half of the tAAPL is gone: 50 tUSD + 0.1 tAAPL at 260 = 76, for 50 + 25 paid.
    expect(r.positions[0]).toMatchObject({ exposure: '76', value: '76', costBasis: '75', realizedPnl: null, closed: false });
    expect(r.positions[0].assets[1]).toMatchObject({ state: 'IN_SYNC', quantity: '0.1', costBasis: '25' });
    expect(r.networks[0].note).toMatch(/last 7 days/);
  });

  it('counts what automatic buying bought and what rebalancing exchanged', async () => {
    const autopilot = contract(6);
    const event = (name: string, data: Record<string, xdr.ScVal>) => ({
      topic: [xdr.ScVal.scvSymbol(name), new Address(owner).toScVal(), nativeToScVal(9, { type: 'u64' })],
      value: xdr.ScVal.scvMap(Object.keys(data).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: data[k] }))),
    });
    const bag_id = nativeToScVal(0, { type: 'u32' });
    const auto = event('bought', { bag_id, token_in: new Address(cash).toScVal(), amount_in: i128(BigInt(1_000_000_000)), received: xdr.ScVal.scvVec([i128(BigInt(500_000_000)), i128(BigInt(2_000_000))]) });
    const moved = event('rebalanced', { bag_id, changes: xdr.ScVal.scvVec([i128(BigInt(-260_000_000)), i128(BigInt(1_000_000))]) });
    const s = server({ aaplBalance: BigInt(5_000_000) });
    s.getEvents.mockImplementation(async () => ({ events: [bought, auto], cursor: cursor(20_000) }) as never);
    const twice = await loadStellarPortfolio(owner, { ...d, autopilot }, s as never);
    expect(s.getEvents.mock.calls[0][0]).toMatchObject({ filters: [{ contractIds: [registry] }, { contractIds: [autopilot] }] });
    // 100 tUSD + 0.4 tAAPL at 260 = 204, for 200 paid.
    expect(twice.positions).toEqual([expect.objectContaining({ costBasis: '200', value: '204' })]);

    s.getEvents.mockImplementation(async () => ({ events: [bought, auto, moved], cursor: cursor(20_000) }) as never);
    const after = await loadStellarPortfolio(owner, { ...d, autopilot }, s as never);
    // 74 tUSD + 0.5 tAAPL at 260 = 204, still for 200 paid; how that splits over the assets is not known.
    expect(after.positions[0]).toMatchObject({ costBasis: '200', value: '204', assets: [{ quantity: '74', costBasis: null }, { quantity: '0.5', costBasis: null }] });
  });

  it('a basket whose tokens are all gone is closed, and what it made is unknown, not zero', async () => {
    const r = await loadStellarPortfolio(owner, d, server({ aaplBalance: BigInt(0), cashBalance: BigInt(0) }) as never);
    expect(r.positions[0]).toMatchObject({ closed: true, realizedPnl: null, href: '/dashboard/bag/stellar-0' });
  });

  it('an unreachable server is an error, and no deployment means no network', async () => {
    const down = { getHealth: async () => { throw new Error('down'); } };
    expect((await loadStellarPortfolio(owner, d, down as never)).networks[0].status).toBe('ERROR');
    expect((await loadStellarPortfolio(owner, null)).networks).toEqual([]);
    expect([isStellarAddress(owner), isStellarAddress(`G${'A'.repeat(55)}`)]).toEqual([true, false]);
  });
});
