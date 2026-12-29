import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { network } from 'hardhat';
import { encodeFunctionData, erc20Abi, type PublicClient } from 'viem';
import { getAavePosition, prepareAaveZap, recordAaveZap, type PreparedZap } from '@/lib/server/aave-zap';
import { observeUserHoldings, sellableHoldingsForBag } from '@/lib/server/position-valuation';
import { reconcileWallet } from '@/lib/server/wallet-reconciliation';
import { TestDatabase, createDraftBag, createTestDatabase } from './pg-harness';

// Real Postgres + Aave's REAL contracts on a local fork of Base Sepolia. Nothing is broadcast and no real funds move.
// Needs an RPC, so it runs only when BASE_FORK_RPC_URL is set (e.g. https://sepolia.base.org).

const RPC = process.env.BASE_FORK_RPC_URL;
// cbETH, not WETH: the test market's WETH supply cap is full most of the time.
const CBETH = '0xd171b9694f7a2597ed006d41f7509aad4b485c4b';
const A_CBETH = '0x9Fd6d1DBAd7c052e0c43f46df36eEc6a68814B63';
const USDC = '0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f';
const NO_POOL = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // Circle's test USDC: no Aave market
const A_USDC = '0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC'; // holds the pool's USDC; used to fund the test wallet
const E = (n: number, d: number) => BigInt(Math.round(n * 1e6)) * BigInt(10) ** BigInt(d - 6);

describe.skipIf(!RPC)('Aave zap on a Base fork', () => {
  let db: TestDatabase;
  let client: PublicClient;
  let rpc: (method: string, params?: unknown[]) => Promise<unknown>;
  let wallet: string;
  let user: { userId: string; walletAddress: string };
  let bagId: string;
  const bag = () => ({ id: bagId, chain: 'base' });
  const clients = () => client;

  const send = async (tx: { to: string; data: string; from?: string; value?: string }) => {
    const hash = (await rpc('eth_sendTransaction', [{ from: tx.from ?? wallet, to: tx.to, data: tx.data, value: tx.value ?? '0x0' }])) as `0x${string}`;
    const receipt = await client.getTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
    return { hash, gas: receipt.gasUsed };
  };
  const run = async (zap: PreparedZap) => {
    for (const a of zap.approvals) {
      await send({ to: a.token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.spender as `0x${string}`, BigInt(a.amountRaw)] }) });
    }
    return send(zap.transaction.value === '0' ? { to: zap.transaction.to, data: zap.transaction.data } : zap.transaction);
  };
  /** Test tokens for the wallet, taken from the aToken contract that holds the pool's. */
  const fund = async (token: string, holder: string, raw: bigint) => {
    await rpc('hardhat_impersonateAccount', [holder]);
    await rpc('hardhat_setBalance', [holder, '0xde0b6b3a7640000']);
    await send({ from: holder, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [wallet as `0x${string}`, raw] }) });
  };
  const balance = (token: string) => client.readContract({ address: token as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf', args: [wallet as `0x${string}`] });
  const track = async (id: string, address: string, decimals: number, raw: bigint) =>
    db.admin.query('insert into bag_investor_holdings (bag_id, user_id, chain, address, decimals, quantity_raw) values ($1,$2,$3,$4,$5,$6)', [id, user.userId, 'base', address, decimals, raw.toString()]);
  const of = async (address: string, id = bagId) => (await getAavePosition(db.client, clients, user, { id, chain: 'base' })).find((a) => a.address === address)!;

  beforeAll(async () => {
    db = await createTestDatabase({ mode: 'fresh' });
    const conn = await network.connect({ chainType: 'op', override: { chainId: 84532, forking: { url: RPC! } } } as never);
    client = (await conn.viem.getPublicClient()) as unknown as PublicClient;
    rpc = (method, params = []) => (client as unknown as { request: (a: unknown) => Promise<unknown> }).request({ method, params });
    // Hardhat's own accounts hold real test tokens on Base Sepolia, so the test uses an address nobody has.
    wallet = '0x5ba6000000000000000000000000000000005ba6';
    await rpc('hardhat_impersonateAccount', [wallet]);
    await rpc('hardhat_setBalance', [wallet, '0x8ac7230489e80000']);
    const userId = (await db.admin.query('insert into users (wallet_address) values ($1) returning id', [wallet])).rows[0].id as string;
    user = { userId, walletAddress: wallet };
    bagId = (await createDraftBag(db, userId)).bag.id;
    // 1 cbETH, 1000 USDC in the wallet.
    await fund(CBETH, A_CBETH, E(1, 18));
    await fund(USDC, A_USDC, E(1000, 6));
    await track(bagId, CBETH, 18, E(1, 18));
    await track(bagId, USDC, 6, E(1000, 6));
    await track(bagId, NO_POOL, 18, E(5, 18));
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('deposits the basket in one transaction, leaves the asset without a pool, and does not book an outflow', async () => {
    expect(await of(NO_POOL)).toMatchObject({ status: 'NO_MARKET', depositableRaw: '0' });
    expect(await of(CBETH)).toMatchObject({ status: 'OPEN', depositableRaw: E(1, 18).toString() });
    const zap = await prepareAaveZap(db.client, clients, user, bag(), 'DEPOSIT');
    expect(zap.legs.map((l) => l.symbol).sort()).toEqual(['USDC', 'cbETH']);
    const { hash, gas } = await run(zap);
    console.log('deposit gas (2 assets)', gas);
    expect(await recordAaveZap(db.client, clients, user, bag(), hash)).toBe('RECORDED');
    expect(await recordAaveZap(db.client, clients, user, bag(), hash)).toBe('RECORDED'); // repeat is harmless
    expect((await db.admin.query('select count(*)::int n from aave_flows')).rows[0].n).toBe(2);
    expect(await balance(CBETH)).toBe(BigInt(0));

    const weth = await of(CBETH);
    expect(BigInt(weth.depositedRaw)).toBeGreaterThanOrEqual(E(1, 18) - BigInt(3));
    expect(BigInt(weth.earnedRaw!)).toBeLessThan(E(0.000001, 18));

    const observed = await observeUserHoldings(db.client, clients, user);
    expect(sellableHoldingsForBag(observed, bagId)!.find((h) => h.address === CBETH)!.sellableRaw).toBe('0');
    const r = await reconcileWallet(db.client, clients, { ...user, assets: [{ chain: 'base', address: CBETH, decimals: 18 }, { chain: 'base', address: USDC, decimals: 6 }] });
    expect(r.assets.map((a) => a.status)).toEqual(['OK', 'OK']);
  });

  it('earns over 30 days, and the yield is this Bag\'s own even when another Bag deposits the same asset', async () => {
    const other = (await createDraftBag(db, user.userId)).bag.id;
    await fund(CBETH, A_CBETH, E(1, 18));
    await track(other, CBETH, 18, E(1, 18));
    await rpc('evm_increaseTime', [30 * 86400]);
    await rpc('evm_mine');
    const before = BigInt((await of(CBETH)).earnedRaw!);
    const zap = await prepareAaveZap(db.client, clients, user, { id: other, chain: 'base' }, 'DEPOSIT');
    const { hash } = await run(zap);
    await recordAaveZap(db.client, clients, user, { id: other, chain: 'base' }, hash);
    const mine = await of(CBETH);
    const usdc = await of(USDC);
    console.log('30 days: CBETH', mine.earnedRaw, 'USDC', usdc.earnedRaw);
    expect(before).toBeGreaterThan(E(0.00005, 18));
    expect(BigInt(mine.earnedRaw!)).toBeGreaterThanOrEqual(before);
    expect(BigInt(mine.earnedRaw!)).toBeLessThan(E(0.01, 18));
    expect(BigInt(usdc.earnedRaw!)).toBeGreaterThan(E(0.01, 6)); // the test market pays about 0.03% a year
    expect(BigInt((await of(CBETH, other)).earnedRaw!)).toBeLessThan(E(0.00001, 18));
  });

  it('withdraws this Bag in one transaction with its yield, and leaves the other Bag\'s deposit alone', async () => {
    const zap = await prepareAaveZap(db.client, clients, user, bag(), 'WITHDRAW');
    expect(zap.approvals).toEqual([]);
    const { hash, gas } = await run(zap);
    console.log('withdraw gas (2 assets)', gas);
    await recordAaveZap(db.client, clients, user, bag(), hash);
    const [weth, usdc] = [await balance(CBETH), await balance(USDC)];
    expect(weth).toBeGreaterThan(E(1, 18));
    expect(usdc).toBeGreaterThan(E(1000.01, 6));
    const mine = await of(CBETH);
    expect(mine.depositedRaw).toBe('0');
    expect(BigInt(mine.earnedRaw!)).toBeGreaterThan(E(0.00005, 18));
    const others = (await db.admin.query("select distinct bag_id from aave_flows where bag_id <> $1", [bagId])).rows[0].bag_id;
    expect(BigInt((await of(CBETH, others)).depositedRaw)).toBeGreaterThan(E(0.999, 18));
  });

  it('finds and returns a deposit whose confirmation never reached BAG, with its yield unknown', async () => {
    const zap = await prepareAaveZap(db.client, clients, user, bag(), 'DEPOSIT', [USDC]);
    await run(zap);
    const usdc = await of(USDC);
    expect(usdc.earnedRaw).toBeNull();
    expect(BigInt(usdc.withdrawableRaw)).toBeGreaterThan(E(990, 6)); // all but the earlier yield, which is in the wallet
    await run(await prepareAaveZap(db.client, clients, user, bag(), 'WITHDRAW', [USDC]));
    expect(await balance(USDC)).toBeGreaterThanOrEqual(E(1000, 6));
  });

  it('never records a transaction that is not this wallet\'s own', async () => {
    const stranger = { ...user, walletAddress: '0x000000000000000000000000000000000000dEaD' };
    const hash = (await db.admin.query('select tx_hash from aave_flows limit 1')).rows[0].tx_hash as string;
    await expect(recordAaveZap(db.client, clients, stranger, bag(), hash)).rejects.toThrow(/does not move/);
    await expect(prepareAaveZap(db.client, clients, user, { id: bagId, chain: 'robinhood' }, 'DEPOSIT')).rejects.toThrow(/no market/);
  });
});
