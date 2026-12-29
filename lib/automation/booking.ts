import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatUnits, parseEventLogs, type Hex, type TransactionReceipt } from 'viem';
import { DCA_EXECUTOR_ABI, dcaLegAmounts } from '@/packages/bag-sdk/src/dca';
import { REBALANCE_EXECUTOR_ABI } from '@/packages/bag-sdk/src/rebalance';
import { getBagById } from '@/lib/server/bag-repo';
import { bookAutomatedPurchase } from '@/lib/server/purchase-execution';
import { largestRemainderBps } from '@/packages/bag-sdk/src';
import type { ChainId } from '@/types/basket-protocol';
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

export type BookOutcome = 'BOOKED' | 'NOT_A_RUN';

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

export async function bookRebalanceRun(admin: SupabaseClient, plan: RebalancePlanRow, receipt: TransactionReceipt): Promise<BookOutcome> {
  if (receipt.status !== 'success') return 'NOT_A_RUN';
  const auth = plan.authorization;
  const own = parseEventLogs({ abi: REBALANCE_EXECUTOR_ABI, logs: receipt.logs }).filter((l) => same(l.address, plan.executor) && 'authorizationId' in l.args && same(l.args.authorizationId as Hex, plan.id));
  if (!own.some((l) => l.eventName === 'Rebalanced')) return 'NOT_A_RUN';
  const asset = (token: string) => {
    const a = auth.assets.find((x) => same(x.asset, token));
    if (!a) throw new Error(`${token} is not an asset of this plan`);
    return { chain: plan.chain, address: a.asset.toLowerCase(), decimals: a.decimals, symbol: a.symbol };
  };
  const sold = own.flatMap((l) => (l.eventName === 'AssetSold' ? [{ ...asset(l.args.token), quantityRaw: l.args.amountIn.toString() }] : []));
  const boughtLogs = own.flatMap((l) => (l.eventName === 'AssetBought' ? [l.args] : []));
  const shares = largestRemainderBps(boughtLogs.map((l) => l.hubSpent)).map((w) => Math.max(1, w));
  const bought = boughtLogs.map((l, i) => ({ ...asset(l.token), quantityRaw: l.received.toString(), weightBps: shares[i] }));

  const bag = await getBagById(admin, plan.bagId);
  if (!bag) return 'NOT_A_RUN';
  const id = bookingId(plan.chainId, receipt.transactionHash, plan.id);
  const { error } = await admin.from('rebalance_intents').insert({
    id,
    user_id: plan.userId,
    wallet_address: auth.owner.toLowerCase(),
    bag_id: plan.bagId,
    target_version: Number(bag.currentVersion),
    status: 'SUBMITTED',
    sells: sold.map(({ quantityRaw, ...s }) => ({ ...s, amountRaw: quantityRaw })),
    buys: bought.map(({ quantityRaw, ...b }) => ({ ...b, expectedOutRaw: quantityRaw, minOutRaw: null })),
    composer_transaction: { to: plan.executor, data: '0x', value: '0', chainId: plan.chainId, approvals: [], automation: plan.id },
    tx_hash: receipt.transactionHash.toLowerCase(),
    expires_at: new Date().toISOString(),
    submitted_at: new Date().toISOString(),
  });
  if (error && error.code !== '23505') throw new Error(error.message);
  const { error: applyError } = await admin.rpc('apply_rebalance_execution', {
    p_intent_id: id,
    p_user_id: plan.userId,
    p_bag_id: plan.bagId,
    p_sold: sold.map((s) => ({ chain: s.chain, address: s.address, decimals: s.decimals, quantity_raw: s.quantityRaw })),
    p_bought: bought.map((b) => ({ chain: b.chain, address: b.address, decimals: b.decimals, quantity_raw: b.quantityRaw, weight_bps: b.weightBps })),
  });
  if (applyError) throw new Error(applyError.message);
  await admin.from('rebalance_intents').update({ result: { sold: sold.map(({ address, quantityRaw }) => ({ address, quantityRaw })), bought: bought.map(({ address, quantityRaw }) => ({ address, quantityRaw })) } }).eq('id', id);
  return 'BOOKED';
}
