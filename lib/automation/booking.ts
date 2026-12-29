import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatUnits, parseEventLogs, type Hex, type TransactionReceipt } from 'viem';
import { DCA_EXECUTOR_ABI, dcaLegAmounts } from '@/packages/bag-sdk/src/dca';
import { REBALANCE_EXECUTOR_ABI } from '@/packages/bag-sdk/src/rebalance';
import { getBagById } from '@/lib/server/bag-repo';
import { bookAutomatedPurchase } from '@/lib/server/purchase-execution';
import { largestRemainderBps } from '@/packages/bag-sdk/src';
import type { ChainId } from '@/types/basket-protocol';
import type { RebalanceRun, RebalanceTrade } from '@/lib/rebalance/keeper';
import type { DcaPlan, RebalancePlanRow } from './store';

// -----------------------------------------------------------------------------
// Books a mined automatic run in the owner's position, from the executor's own
// events in the receipt and through the same accounting RPCs a user-signed
// purchase or rebalance uses. The row id is derived from the transaction, so a
// run is booked once however often this is called. No fee is taken.
// -----------------------------------------------------------------------------

/** One stable row id per (chain, transaction, plan). */
export function bookingId(chainId: number, hash: string, planId: string): string {
  const h = createHash('sha256').update(`bag-automation:${chainId}:${hash.toLowerCase()}:${planId.toLowerCase()}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** NOT_BOOKABLE: it ran, but the position no longer shows what it sold. */
export type BookOutcome = 'BOOKED' | 'NOT_A_RUN' | 'NOT_BOOKABLE';

export async function bookDcaRun(admin: SupabaseClient, plan: DcaPlan, receipt: TransactionReceipt, stable: { address: string; decimals: number; symbol: string }): Promise<BookOutcome> {
  const auth = plan.authorization;
  if (receipt.status !== 'success' || !same(auth.recipient, auth.owner)) return 'NOT_A_RUN';
  const logs = parseEventLogs({ abi: DCA_EXECUTOR_ABI, eventName: 'AssetDelivered', logs: receipt.logs }).filter((l) => same(l.address, plan.executor) && same(l.args.authorizationId, plan.id));
  if (logs.length !== auth.assets.length) return 'NOT_A_RUN';
  const bag = await getBagById(admin, plan.bagId);
  if (!bag) return 'NOT_A_RUN';
  const legs = dcaLegAmounts(auth);
  const chain = plan.chain as ChainId;
  await bookAutomatedPurchase(admin, {
    id: bookingId(plan.chainId, receipt.transactionHash, plan.id),
    userId: plan.userId,
    walletAddress: auth.owner.toLowerCase(),
    bagId: plan.bagId,
    recipeVersion: Number(bag.currentVersion),
    compositionHash: auth.bag.compositionHash,
    txHash: receipt.transactionHash,
    chain,
    input: { address: stable.address, decimals: stable.decimals, symbol: stable.symbol, amountRaw: auth.schedule.amountPerRun.toString(), usd: formatUnits(auth.schedule.amountPerRun, stable.decimals) },
    fills: auth.assets.map((a, i) => {
      const l = logs.find((x) => same(x.args.token, a.asset));
      if (!l) throw new Error(`${a.symbol} is missing from the run's events`);
      return { address: a.asset.toLowerCase(), symbol: a.symbol, decimals: a.decimals, inputRaw: legs[i].toString(), outputRaw: (l.args.balanceAfter - l.args.balanceBefore).toString(), minOutputRaw: l.args.minReceived.toString() };
    }),
  });
  return 'BOOKED';
}

type Leg = { chain: string; address: string; decimals: number; symbol: string; quantityRaw: string };

const legOf = (plan: RebalancePlanRow, token: string, quantityRaw: bigint): Leg => {
  const a = plan.authorization.assets.find((x) => same(x.asset, token));
  if (!a) throw new Error(`${token} is not an asset of this plan`);
  return { chain: plan.chain, address: a.asset.toLowerCase(), decimals: a.decimals, symbol: a.symbol, quantityRaw: quantityRaw.toString() };
};

async function insertRebalance(admin: SupabaseClient, plan: RebalancePlanRow, hash: Hex, sold: Leg[], bought: (Leg & { weightBps: number })[]): Promise<string> {
  const bag = await getBagById(admin, plan.bagId);
  if (!bag) throw new Error('the Bag of this plan no longer exists');
  const id = bookingId(plan.chainId, hash, plan.id);
  const now = new Date().toISOString();
  const { error } = await admin.from('rebalance_intents').insert({
    id,
    user_id: plan.userId,
    wallet_address: plan.authorization.owner.toLowerCase(),
    bag_id: plan.bagId,
    target_version: bag.currentVersion,
    status: 'SUBMITTED',
    sells: sold.map(({ quantityRaw, ...s }) => ({ ...s, amountRaw: quantityRaw })),
    buys: bought.map(({ quantityRaw, ...b }) => ({ ...b, expectedOutRaw: quantityRaw, minOutRaw: null })),
    // `automation` marks a row only this module settles (rebalance-execution.ts leaves it alone).
    composer_transaction: { to: plan.executor, data: '0x', value: '0', chainId: plan.chainId, approvals: [], automation: plan.id },
    tx_hash: hash.toLowerCase(),
    expires_at: now,
    submitted_at: now,
  });
  if (error && error.code !== '23505') throw new Error(error.message);
  return id;
}

/**
 * Recorded the moment the bot sends: while a rebalance is SUBMITTED, wallet reconciliation does not read what it
 * sold as money leaving the position, and no sale or second rebalance of the position is started.
 */
export async function recordSentRebalance(admin: SupabaseClient, plan: RebalancePlanRow, hash: Hex, run: RebalanceRun): Promise<void> {
  const leg = (t: RebalanceTrade, quantity: bigint) => legOf(plan, plan.authorization.assets[Number(t.assetIndex)].asset, quantity);
  await insertRebalance(admin, plan, hash, run.sells.map((t) => leg(t, t.amount)), run.buys.map((t) => ({ ...leg(t, t.minOut), weightBps: Number(t.amount) })));
}

/** Closes the row of a sent rebalance that will never run. False: it was sent less than an hour ago, so it still may. */
export async function closeLostRebalance(admin: SupabaseClient, plan: RebalancePlanRow, hash: Hex, reverted: boolean): Promise<boolean> {
  const id = bookingId(plan.chainId, hash, plan.id);
  const { data, error } = await admin.from('rebalance_intents').select('submitted_at').eq('id', id).maybeSingle<{ submitted_at: string }>();
  if (error) throw new Error(error.message);
  if (!data) return true;
  if (!reverted && Date.now() - Date.parse(data.submitted_at) < 3_600_000) return false;
  const { error: failed } = await admin
    .from('rebalance_intents')
    .update({ status: 'FAILED', failure_code: reverted ? 'TX_REVERTED' : 'TX_NOT_FOUND', failure_message: 'The automatic rebalance did not run. Nothing moved.', updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'SUBMITTED');
  if (failed) throw new Error(failed.message);
  return true;
}

export async function bookRebalanceRun(admin: SupabaseClient, plan: RebalancePlanRow, receipt: TransactionReceipt): Promise<BookOutcome> {
  if (receipt.status !== 'success') return 'NOT_A_RUN';
  const own = parseEventLogs({ abi: REBALANCE_EXECUTOR_ABI, logs: receipt.logs }).filter((l) => same(l.address, plan.executor) && 'authorizationId' in l.args && same(l.args.authorizationId as Hex, plan.id));
  if (!own.some((l) => l.eventName === 'Rebalanced')) return 'NOT_A_RUN';
  const sold = own.flatMap((l) => (l.eventName === 'AssetSold' ? [legOf(plan, l.args.token, l.args.amountIn)] : []));
  const boughtLogs = own.flatMap((l) => (l.eventName === 'AssetBought' ? [l.args] : []));
  const shares = largestRemainderBps(boughtLogs.map((l) => l.hubSpent)).map((w) => Math.max(1, w));
  const bought = boughtLogs.map((l, i) => ({ ...legOf(plan, l.token, l.received), weightBps: shares[i] }));

  const id = await insertRebalance(admin, plan, receipt.transactionHash, sold, bought);
  const { error } = await admin.rpc('apply_rebalance_execution', {
    p_intent_id: id,
    p_user_id: plan.userId,
    p_bag_id: plan.bagId,
    p_sold: sold.map((s) => ({ chain: s.chain, address: s.address, decimals: s.decimals, quantity_raw: s.quantityRaw })),
    p_bought: bought.map((b) => ({ chain: b.chain, address: b.address, decimals: b.decimals, quantity_raw: b.quantityRaw, weight_bps: b.weightBps })),
  });
  const result = { sold: sold.map(({ address, quantityRaw }) => ({ address, quantityRaw })), bought: bought.map(({ address, quantityRaw }) => ({ address, quantityRaw })) };
  if (error) {
    // As for a rebalance signed in the app: one that ran but cannot be booked (the sold tokens were already taken off
    // the position) is never forced. Anything else is tried again.
    if (!/INVESTOR_HOLDINGS_UNDERFLOW|INVALID_ACCOUNTING_DELTA|INTENT_NOT_EXECUTABLE/.test(error.message)) throw new Error(error.message);
    await admin.from('rebalance_intents').update({ status: 'FAILED', failure_code: 'ACCOUNTING_FAILED', failure_message: error.message, result }).eq('id', id);
    return 'NOT_BOOKABLE';
  }
  await admin.from('rebalance_intents').update({ result }).eq('id', id);
  return 'BOOKED';
}
