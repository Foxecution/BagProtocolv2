import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { concat, erc20Abi, formatUnits, isAddressEqual, parseEventLogs, slice, toHex, zeroAddress, type Hex, type Log } from 'viem';
import type { SessionPayload } from '@/lib/auth/session';
import { BAG_ARRIVAL_ABI, decodeOrder, encodeOrder, planShares, type ArrivalOrder } from '@/lib/bag-arrival/order';
import { evm, isEvm } from '@/lib/bridge-router/networks';
import type { NetworkId } from '@/lib/bridge-router/types';
import { BAG_CHAINS } from '@/lib/config/chains';
import { DEPLOYMENTS } from '@/lib/config/deployments';
import { listAssets } from '@/lib/server/asset-repo';
import { getBagById, getBagVersions } from '@/lib/server/bag-repo';
import { openFeeRedemptionFor } from '@/lib/server/fee-redemption-lock';
import { TX_HASH_RE } from '@/lib/server/intent-tx-claims';
import { bagSlippageBps, bookAutomatedPurchase, prepareBagPurchaseContext, type PurchaseExecutionError } from '@/lib/server/purchase-execution';

// -----------------------------------------------------------------------------
// A Bag bought with money that arrives from another network (docs/BAG_ARRIVAL.md).
//
//   planArrival   the same checks as a normal purchase, then an order for BagArrival
//   bookArrival   after it ran: reads the transaction and adds the purchase to the buyer's position
//
// Nothing is stored in between. The order travels with the payment, and its nonce is this server's mark on it: only
// an order planned here, for that Bag and version and with those routes, can be booked. Without the mark a buyer could
// route through a pool of their own at an invented price and have the volume counted.
// -----------------------------------------------------------------------------

export const BAG_ARRIVAL_PROVIDER_ID = 'bag-arrival';

/** The price may move this much between planning and arrival before the purchase waits for its owner instead. */
const ARRIVES_AT_LEAST_BPS = BigInt(9_700);
/** Money beyond the plan has no route that was checked for it, so no more than this is counted. */
const COUNTED_AT_MOST_BPS = BigInt(12_000);
const BPS = BigInt(10_000);
const VALID_SECONDS = 7_200;

/** Something the buyer can read. `retry`: it may work in a moment. */
export class ArrivalError extends Error {
  constructor(message: string, readonly retry = false) {
    super(message);
  }
}

// The nonce: 4 bytes of the Bag's version, 8 random, 20 of a keyed hash over everything else in the order.
const BLANK: Hex = toHex(0, { size: 20 });
function mark(bagId: string, chain: string, order: ArrivalOrder, start: Hex): Hex {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET is not set (or shorter than 32 characters).');
  const hash = createHmac('sha256', secret).update(`bag-arrival-order:${chain}:${bagId}:${encodeOrder({ ...order, nonce: concat([start, BLANK]) })}`).digest();
  return toHex(hash.subarray(0, 20));
}
export function signOrder(bagId: string, chain: string, version: number, order: Omit<ArrivalOrder, 'nonce'>): ArrivalOrder {
  const start = concat([toHex(version, { size: 4 }), toHex(randomBytes(8))]);
  const draft = { ...order, nonce: concat([start, BLANK]) };
  return { ...draft, nonce: concat([start, mark(bagId, chain, draft, start)]) };
}
/** The version this server planned the order for, or null when it did not plan it for this Bag. */
export function orderVersion(bagId: string, chain: string, order: ArrivalOrder): number | null {
  const start = slice(order.nonce, 0, 12);
  const ours = timingSafeEqual(Buffer.from(slice(order.nonce, 12).slice(2), 'hex'), Buffer.from(mark(bagId, chain, order, start).slice(2), 'hex'));
  return ours ? Number(slice(start, 0, 4)) : null;
}

function networkOf(chain: string) {
  const id = chain as NetworkId;
  const arrival = isEvm(id) ? DEPLOYMENTS[id]?.arrival : undefined;
  if (!isEvm(id) || !arrival) throw new ArrivalError('This Bag cannot be bought from another network in one go.');
  return { ...evm(id), arrival: arrival as Hex };
}

export type PlanOutcome = { ok: true; value: { order: Hex; vault: Hex } } | { ok: false; error: PurchaseExecutionError };

/** An order that buys the Bag with about `amountRaw` of the network's stablecoin once it is there. */
export async function planArrival(admin: SupabaseClient, session: SessionPayload, bagId: string, amountRaw: bigint): Promise<PlanOutcome> {
  const bag = await getBagById(admin, bagId);
  if (!bag) return { ok: false, error: { kind: 'BAG_NOT_FOUND' } };
  const { client, stable, search, arrival } = networkOf(bag.chain);
  const input = (await listAssets(admin, { status: 'VERIFIED' })).find((a) => a.chain === bag.chain && a.address.toLowerCase() === stable.toLowerCase());
  if (!input) return { ok: false, error: { kind: 'UNKNOWN_INPUT_ASSET' } };

  const prepared = await prepareBagPurchaseContext(admin, bagId, input.id, formatUnits(amountRaw, input.decimals));
  if (!prepared.ok) return prepared;
  const { version, fallback } = prepared.value;
  const sale = await openFeeRedemptionFor(admin, session.userId, bag, version);
  if (sale) return { ok: false, error: { kind: 'REDEEM_IN_PROGRESS', intentId: sale.id } };
  if (fallback || version.recipe.assets.some((a) => a.chain !== bag.chain || a.address.toLowerCase() === zeroAddress)) {
    throw new ArrivalError('This Bag cannot be bought from another network in one go right now.');
  }

  const minAmountIn = (amountRaw * ARRIVES_AT_LEAST_BPS) / BPS;
  const basket = version.recipe.assets.filter((a) => a.weightBps > 0).map((a) => ({ address: a.address as Hex, weightBps: a.weightBps }));
  const shares = await planShares(search, stable, minAmountIn, basket, bagSlippageBps(version)).catch((e: Error) => {
    throw new ArrivalError(/^No route|needs no purchase/.test(e.message) ? 'This Bag has no direct route for this amount right now.' : 'The prices could not be read just now. Try again.', true);
  });
  const order = signOrder(bagId, bag.chain, version.version, {
    owner: session.walletAddress as Hex, tokenIn: stable, minAmountIn, shares, deadline: BigInt(Math.floor(Date.now() / 1000) + VALID_SECONDS),
  });
  const vault = await client.readContract({ address: arrival, abi: BAG_ARRIVAL_ABI, functionName: 'addressOf', args: [order] });
  return { ok: true, value: { order: encodeOrder(order), vault } };
}

const same = (a: Hex, b: Hex) => isAddressEqual(a, b);

/** What an order's vault spent and delivered, from the logs of the transaction that ran it. Null if it did not run there. */
export function readPurchase(logs: Log[], arrival: Hex, vault: Hex, order: ArrivalOrder) {
  const ran = parseEventLogs({ abi: BAG_ARRIVAL_ABI, eventName: 'Executed', logs }).some((l) => same(l.address, arrival) && same(l.args.vault, vault) && same(l.args.owner, order.owner));
  if (!ran) return null;
  const moved = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs }).filter((l) => same(l.args.from, vault));
  const sum = (token: Hex, to?: Hex) => moved.reduce((n, l) => (same(l.address, token) && (!to || same(l.args.to, to)) ? n + l.args.value : n), BigInt(0));
  const spent = sum(order.tokenIn);
  let left = spent;
  const fills = order.shares.map((s, i) => {
    // As the contract splits it: the last share takes the rounding remainder.
    const inputRaw = i === order.shares.length - 1 ? left : (spent * s.bps) / BPS;
    left -= inputRaw;
    return { token: s.tokenOut, inputRaw, outputRaw: sum(s.tokenOut, order.owner), minOutputRaw: s.minOut };
  });
  return { spent, fills };
}

/** One stable row id per (chain, transaction, order): booking again finds the same row. */
function bookingId(chain: string, txHash: string, vault: Hex): string {
  const h = createHash('sha256').update(`bag-arrival:${chain}:${txHash.toLowerCase()}:${vault.toLowerCase()}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Adds a purchase that ran to its buyer's position. Safe to repeat. */
export async function bookArrival(admin: SupabaseClient, session: SessionPayload, bagId: string, txHash: string, encoded: Hex): Promise<void> {
  if (!TX_HASH_RE.test(txHash)) throw new ArrivalError('That is not a transaction.');
  const bag = await getBagById(admin, bagId);
  if (!bag) throw new ArrivalError('Bag not found.');
  const { client, stable, arrival } = networkOf(bag.chain);
  let order: ArrivalOrder;
  try {
    order = decodeOrder(encoded);
  } catch {
    throw new ArrivalError('That is not an order.');
  }
  const planned = orderVersion(bagId, bag.chain, order);
  if (planned === null) throw new ArrivalError('This order was not planned for this Bag.');
  if (!same(order.owner, session.walletAddress as Hex)) throw new ArrivalError('This purchase belongs to another wallet. Sign in with the one that receives the Bag.');
  const version = (await getBagVersions(admin, bagId)).find((v) => v.version === planned);
  if (!version) throw new ArrivalError('This version of the Bag is not known.');

  const [receipt, vault] = await Promise.all([
    client.getTransactionReceipt({ hash: txHash as Hex }).catch(() => null),
    client.readContract({ address: arrival, abi: BAG_ARRIVAL_ABI, functionName: 'addressOf', args: [order] }),
  ]);
  if (!receipt) throw new ArrivalError('The network does not show this transaction yet.', true);
  const bought = receipt.status === 'success' ? readPurchase(receipt.logs, arrival, vault, order) : null;
  if (!bought) throw new ArrivalError('This transaction did not buy the Bag.');

  const [most, decimals] = [(order.minAmountIn * COUNTED_AT_MOST_BPS) / BPS, 6];
  const counted = bought.spent > most ? most : bought.spent;
  await bookAutomatedPurchase(admin, {
    id: bookingId(bag.chain, txHash, vault),
    userId: session.userId,
    walletAddress: session.walletAddress,
    bagId,
    recipeVersion: version.version,
    compositionHash: version.compositionHash,
    txHash,
    chain: bag.chain,
    providerId: BAG_ARRIVAL_PROVIDER_ID,
    input: { address: stable.toLowerCase(), decimals, symbol: BAG_CHAINS[bag.chain as keyof typeof BAG_CHAINS].sweepOutputToken.symbol, amountRaw: `${bought.spent}`, usd: formatUnits(counted, decimals) },
    fills: bought.fills.map((f) => {
      const asset = version.recipe.assets.find((a) => a.address.toLowerCase() === f.token.toLowerCase());
      if (!asset) throw new ArrivalError('This purchase does not match the Bag.');
      return { address: asset.address.toLowerCase(), symbol: asset.symbol, decimals: asset.decimals, inputRaw: `${f.inputRaw}`, outputRaw: `${f.outputRaw}`, minOutputRaw: `${f.minOutputRaw}` };
    }),
  });
}
