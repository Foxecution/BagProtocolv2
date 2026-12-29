import type { SupabaseClient } from '@supabase/supabase-js';
import type { PublicClient } from 'viem';
import { BAG_CHAINS, isBagChain, type BagChain } from '@/lib/config/chains';
import { aaveMarket, aaveReserve, type AaveMarket, type AaveReserve } from '@/lib/lending/aave-markets';
import { AAVE_POOL_ABI, ATOKEN_ABI, buildDeposit, buildWithdraw, readPoolEvents, type ZapTransaction } from '@/lib/lending/aave-pool';
import { WORTHWHILE_APY_PERCENT, bagDeposit, decodeReserveConfig, supplyApyPercent, supplyRoomRaw, valueOfScaled, type AaveFlow } from '@/lib/lending/aave-math';
import { MULTICALL3_ADDRESS } from '@/lib/server/wallet-holdings';
import { readHeldBalancesAtBlock } from '@/lib/server/aave-balances';
import type { HoldingsClients } from '@/lib/server/position-valuation';

// -----------------------------------------------------------------------------
// One-tap Aave deposits and withdrawals for a Bag's assets.
//
// The server only reads and encodes: the user's wallet signs one pool
// transaction, tokens go wallet → Aave and come back Aave → wallet, and the
// aTokens stay in the wallet. Yield comes from the pool's own events (table
// aave_flows, read from confirmed receipts) and the wallet's aToken units.
// Anything unreadable refuses; nothing is guessed.
// -----------------------------------------------------------------------------

export class AaveZapError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ZapUser {
  userId: string;
  walletAddress: string;
}

export type AaveAssetStatus = 'OPEN' | 'NO_MARKET' | 'FROZEN' | 'PAUSED' | 'CAP_REACHED';

export interface AaveAssetPosition {
  address: string;
  symbol: string | null;
  decimals: number;
  status: AaveAssetStatus;
  apyPercent: number | null;
  /** Preselected for the one-tap deposit: the pool is open and pays something worth the gas. */
  worthwhile: boolean;
  /** What a deposit would take from the wallet now. */
  depositableRaw: string;
  /** This Bag's part in Aave now, yield included. */
  depositedRaw: string;
  /** Yield since the first deposit, withdrawn part included; null when it cannot be known. */
  earnedRaw: string | null;
  /** What a withdrawal would bring back now; below depositedRaw when the pool is short of cash. */
  withdrawableRaw: string;
}

interface AssetState extends AaveAssetPosition {
  reserve: AaveReserve | null;
  /** The withdrawal can take the wallet's whole aToken balance, leaving no dust. */
  takesAll: boolean;
}

const ZERO = BigInt(0);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const sub = (a: bigint, b: bigint) => (a > b ? a - b : ZERO);
/** Interest of the seconds between reading and mining stays behind when another deposit shares the aToken; not worth showing. */
const dustRaw = (decimals: number) => {
  const d = BigInt(10) ** BigInt(Math.max(decimals - 8, 0));
  return d > BigInt(10) ? d : BigInt(10);
};
/** Room kept under a supply cap for interest accruing until the transaction lands. */
const withMargin = (room: bigint) => room - room / BigInt(1000);

async function listFlows(admin: SupabaseClient, userId: string, chain: string): Promise<AaveFlow[]> {
  const out: AaveFlow[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await admin
      .from('aave_flows')
      .select('bag_id, asset, kind, amount_raw, liquidity_index')
      .eq('user_id', userId)
      .eq('chain', chain)
      .order('block_number', { ascending: true })
      .order('log_index', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + page - 1);
    // Without the table a deposit could not be recorded, so the feature is off rather than half working.
    if (error) throw new AaveZapError(503, 'Aave deposits are not available on this deployment yet.');
    const rows = (data ?? []) as unknown as { bag_id: string; asset: string; kind: 'SUPPLY' | 'WITHDRAW'; amount_raw: string; liquidity_index: string }[];
    out.push(...rows.map((r) => ({ bagId: r.bag_id, asset: r.asset, kind: r.kind, amountRaw: BigInt(r.amount_raw), index: BigInt(r.liquidity_index) })));
    if (rows.length < page) return out;
  }
}

async function listTracked(admin: SupabaseClient, userId: string, bagId: string, chain: string) {
  const { data, error } = await admin.from('bag_investor_holdings').select('address, decimals, quantity_raw').eq('user_id', userId).eq('bag_id', bagId).eq('chain', chain);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { address: string; decimals: number; quantity_raw: string }[])
    .filter((r) => /^\d+$/.test(r.quantity_raw) && BigInt(r.quantity_raw) > ZERO)
    .map((r) => ({ address: r.address.toLowerCase(), decimals: r.decimals, trackedRaw: BigInt(r.quantity_raw) }));
}

async function readReserves(client: PublicClient, reserves: AaveReserve[], market: AaveMarket, owner: string, blockNumber: bigint) {
  if (reserves.length === 0) return [];
  const pool = market.pool;
  const contracts = reserves.flatMap((r) => [
    { address: pool, abi: AAVE_POOL_ABI, functionName: 'getReserveData' as const, args: [r.asset] as const },
    { address: pool, abi: AAVE_POOL_ABI, functionName: 'getReserveNormalizedIncome' as const, args: [r.asset] as const },
    market.multicall
      ? { address: pool, abi: AAVE_POOL_ABI, functionName: 'getVirtualUnderlyingBalance' as const, args: [r.asset] as const }
      : { address: r.asset, abi: ATOKEN_ABI, functionName: 'balanceOf' as const, args: [r.aToken] as const },
    { address: r.aToken, abi: ATOKEN_ABI, functionName: 'scaledBalanceOf' as const, args: [owner as `0x${string}`] as const },
    { address: r.aToken, abi: ATOKEN_ABI, functionName: 'totalSupply' as const },
  ]);
  const res = (await client.multicall({ multicallAddress: MULTICALL3_ADDRESS, allowFailure: false, contracts: contracts as never, blockNumber })) as unknown[];
  return reserves.map((r, i) => {
    const [data, index, liquidity, scaled, supplied] = res.slice(i * 5, i * 5 + 5) as [
      { configuration: bigint; currentLiquidityRate: bigint; aTokenAddress: string; accruedToTreasury: bigint },
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    if (data.aTokenAddress.toLowerCase() !== r.aToken.toLowerCase()) throw new Error(`Aave's ${r.symbol} market does not match the pinned one.`);
    const cfg = decodeReserveConfig(data.configuration);
    const room = supplyRoomRaw(cfg, r.decimals, supplied + valueOfScaled(data.accruedToTreasury, index));
    return { reserve: r, cfg, index, liquidity, scaled, room: room === null ? null : withMargin(room), apyPercent: supplyApyPercent(data.currentLiquidityRate) };
  });
}

interface BagState {
  chain: BagChain;
  market: AaveMarket;
  assets: AssetState[];
}

async function loadState(admin: SupabaseClient, clients: HoldingsClients, user: ZapUser, bag: { id: string; chain: string }): Promise<BagState> {
  const market = aaveMarket(bag.chain);
  if (!market || !isBagChain(bag.chain)) throw new AaveZapError(404, 'Aave has no market on this network.');
  const chain = bag.chain;
  const [flows, tracked] = await Promise.all([listFlows(admin, user.userId, chain), listTracked(admin, user.userId, bag.id, chain)]);
  // Assets still tracked, plus any deposited earlier that the Bag no longer tracks.
  const rows = new Map(tracked.map((t) => [t.address, t]));
  for (const f of flows) {
    const reserve = aaveReserve(chain, f.asset);
    if (f.bagId === bag.id && reserve && !rows.has(f.asset)) rows.set(f.asset, { address: f.asset, decimals: reserve.decimals, trackedRaw: ZERO });
  }
  const list = [...rows.values()];
  if (list.length === 0) return { chain, market, assets: [] };

  const client = typeof clients === 'function' ? clients(chain) : clients;
  if ((await client.getChainId()) !== BAG_CHAINS[chain].chainId) throw new Error('RPC chain mismatch');
  const block = await client.getBlockNumber();
  const listed = list.flatMap((a) => aaveReserve(chain, a.address) ?? []);
  const [held, reserves] = await Promise.all([
    readHeldBalancesAtBlock(client, chain, user.walletAddress, list, block),
    readReserves(client, listed, market, user.walletAddress, block),
  ]);
  const byAsset = new Map(reserves.map((r) => [r.reserve.asset.toLowerCase(), r]));

  const assets = list.map((a, i): AssetState => {
    const balance = held[i];
    if (!balance) throw new Error('Wallet balances could not be read right now.');
    const r = byAsset.get(a.address);
    if (!r) {
      return { address: a.address, symbol: null, decimals: a.decimals, status: 'NO_MARKET', apyPercent: null, worthwhile: false, depositableRaw: '0', depositedRaw: '0', earnedRaw: '0', withdrawableRaw: '0', reserve: null, takesAll: false };
    }
    const own = bagDeposit(flows, bag.id, a.address, r.scaled, r.index);
    // aTokens no Bag recorded (a deposit made on Aave's own site, or whose confirmation never reached BAG) stand in
    // for what this Bag is missing from the wallet, so they can be withdrawn from here too. Their yield is unknown.
    const recordedAll = [...new Set(flows.map((f) => f.bagId))].reduce((s, id) => s + bagDeposit(flows, id, a.address, r.scaled, r.index).valueRaw, ZERO);
    const missing = sub(sub(a.trackedRaw, balance.walletRaw), own.valueRaw);
    const adopted = min(sub(balance.depositedRaw, recordedAll), missing);
    const total = own.valueRaw + adopted;
    const deposited = total <= dustRaw(r.reserve.decimals) ? ZERO : total;

    const status: AaveAssetStatus = !r.cfg.active || r.cfg.paused ? 'PAUSED' : r.cfg.frozen ? 'FROZEN' : r.room === ZERO ? 'CAP_REACHED' : 'OPEN';
    const wanted = min(sub(a.trackedRaw, deposited), balance.walletRaw);
    const depositable = status !== 'OPEN' ? ZERO : r.room === null ? wanted : min(wanted, r.room);
    const withdrawable = !r.cfg.active || r.cfg.paused ? ZERO : min(deposited, r.liquidity);
    // The last unit or two is rounding; asking for the maximum avoids leaving it behind.
    const takesAll = withdrawable > ZERO && withdrawable === deposited && deposited + BigInt(flows.length + 2) >= balance.depositedRaw && r.liquidity >= balance.depositedRaw;
    return {
      address: a.address,
      symbol: r.reserve.symbol,
      decimals: r.reserve.decimals,
      status,
      apyPercent: r.apyPercent,
      worthwhile: status === 'OPEN' && r.apyPercent >= WORTHWHILE_APY_PERCENT,
      depositableRaw: depositable.toString(),
      depositedRaw: deposited.toString(),
      earnedRaw: adopted > dustRaw(r.reserve.decimals) ? null : (own.earnedRaw?.toString() ?? null),
      withdrawableRaw: withdrawable.toString(),
      reserve: r.reserve,
      takesAll,
    };
  });
  return { chain, market, assets };
}

/** What this Bag has, or could put, in Aave. Throws AaveZapError when the feature does not apply. */
export async function getAavePosition(admin: SupabaseClient, clients: HoldingsClients, user: ZapUser, bag: { id: string; chain: string }): Promise<AaveAssetPosition[]> {
  const { assets } = await loadState(admin, clients, user, bag);
  return assets.map(({ reserve: _reserve, takesAll: _takesAll, ...view }) => view);
}

export interface PreparedZap extends ZapTransaction {
  legs: { address: string; symbol: string; decimals: number; amountRaw: string }[];
}

/**
 * The one transaction that deposits, or withdraws, this Bag's assets. `only` limits it to the assets the user left
 * selected. Amounts always come from the chain and BAG's books, never from the client.
 */
export async function prepareAaveZap(
  admin: SupabaseClient,
  clients: HoldingsClients,
  user: ZapUser,
  bag: { id: string; chain: string },
  action: 'DEPOSIT' | 'WITHDRAW',
  only?: string[]
): Promise<PreparedZap> {
  const { chain, market, assets } = await loadState(admin, clients, user, bag);
  const wanted = only && new Set(only.map((a) => a.toLowerCase()));
  const legs = assets.flatMap((a) => {
    const amount = BigInt(action === 'DEPOSIT' ? a.depositableRaw : a.withdrawableRaw);
    if (!a.reserve || amount === ZERO || (wanted && !wanted.has(a.address))) return [];
    return [{ asset: a.reserve.asset, symbol: a.reserve.symbol, decimals: a.decimals, amount, takesAll: a.takesAll }];
  });
  if (legs.length === 0) throw new AaveZapError(409, action === 'DEPOSIT' ? 'Nothing in this Bag can be deposited right now.' : 'Nothing can be withdrawn right now.');
  const chainId = BAG_CHAINS[chain].chainId;
  const zap =
    action === 'DEPOSIT'
      ? buildDeposit(market, chainId, user.walletAddress, legs.map((l) => ({ asset: l.asset, amountRaw: l.amount })))
      : buildWithdraw(market, chainId, user.walletAddress, legs.map((l) => ({ asset: l.asset, amountRaw: l.takesAll ? ('MAX' as const) : l.amount })));
  return { ...zap, legs: legs.map((l) => ({ address: l.asset.toLowerCase(), symbol: l.symbol, decimals: l.decimals, amountRaw: l.amount.toString() })) };
}

/**
 * Records a confirmed deposit or withdrawal from its receipt. Safe to repeat: an event is stored once, for the Bag it
 * was first reported for. 'PENDING' while the chain has no receipt yet.
 */
export async function recordAaveZap(
  admin: SupabaseClient,
  clients: HoldingsClients,
  user: ZapUser,
  bag: { id: string; chain: string },
  txHash: string
): Promise<'RECORDED' | 'PENDING'> {
  const market = aaveMarket(bag.chain);
  if (!market || !isBagChain(bag.chain)) throw new AaveZapError(404, 'Aave has no market on this network.');
  const chain = bag.chain;
  const client = typeof clients === 'function' ? clients(chain) : clients;
  if ((await client.getChainId()) !== BAG_CHAINS[chain].chainId) throw new Error('RPC chain mismatch');
  const hash = txHash.toLowerCase() as `0x${string}`;
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash });
  } catch (err) {
    if ((err as Error).name === 'TransactionReceiptNotFoundError') return 'PENDING';
    throw err;
  }
  if (receipt.status !== 'success') throw new AaveZapError(422, 'That transaction failed on chain. Nothing moved.');

  const [flows, tracked] = await Promise.all([listFlows(admin, user.userId, chain), listTracked(admin, user.userId, bag.id, chain)]);
  const known = new Set([...tracked.map((t) => t.address), ...flows.filter((f) => f.bagId === bag.id).map((f) => f.asset)]);
  const events = readPoolEvents(market, user.walletAddress, receipt.logs).filter((e) => known.has(e.asset));
  if (events.length === 0) throw new AaveZapError(422, "That transaction does not move this Bag's assets in or out of Aave.");
  const { error } = await admin.from('aave_flows').upsert(
    events.map((e) => ({
      user_id: user.userId,
      bag_id: bag.id,
      chain,
      asset: e.asset,
      kind: e.kind,
      amount_raw: e.amountRaw.toString(),
      liquidity_index: e.index.toString(),
      tx_hash: hash,
      log_index: e.logIndex,
      block_number: Number(receipt.blockNumber),
    })),
    { onConflict: 'chain,tx_hash,log_index', ignoreDuplicates: true }
  );
  if (error) throw new Error(error.message);
  return 'RECORDED';
}
