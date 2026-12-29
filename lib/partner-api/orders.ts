import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { PurchaseIntent, PurchaseIntentStatus } from '@/types/purchase-intent';
import type { RedeemIntent } from '@/types/redeem-intent';
import type { SessionPayload } from '@/lib/auth/session';
import { trackComposerTransaction } from '@/lib/blockchain/composer-status';
import { TX_HASH_RE } from '@/lib/server/intent-tx-claims';
import { verifyExecution } from '@/lib/server/purchase-execution';
import { getPurchaseIntentForUser, updatePurchaseIntentStatus } from '@/lib/server/purchase-intent-repo';
import { verifyRedeemExecution } from '@/lib/server/redeem-execution';
import { getRedeemIntentForUser, updateRedeemIntentStatus } from '@/lib/server/redeem-intent-repo';
import { ApiError, type ApiOrder } from './types';

// -----------------------------------------------------------------------------
// After the user's wallet sent a transaction, its hash is reported here. The
// hash proves nothing by itself: the app's own verification reads the chain and
// only then books the trade, so a false report changes no balance.
// -----------------------------------------------------------------------------

export const reportBody = z.object({ txHash: z.string().regex(TX_HASH_RE, 'must be a 0x transaction hash') }).strict();

type Order = { side: 'BUY'; intent: PurchaseIntent } | { side: 'SELL'; intent: RedeemIntent };

const STATUS: Record<PurchaseIntentStatus, ApiOrder['status']> = {
  DRAFT: 'AWAITING_TRANSACTION',
  QUOTED: 'AWAITING_TRANSACTION',
  READY: 'AWAITING_TRANSACTION',
  AWAITING_SIGNATURE: 'AWAITING_TRANSACTION',
  SUBMITTED: 'CONFIRMING',
  CONFIRMING: 'CONFIRMING',
  COMPLETED: 'COMPLETED',
  PARTIAL_SUCCESS: 'PARTIAL',
  RECONCILIATION_REQUIRED: 'PARTIAL',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
};

const hashOf = ({ intent }: Order) => intent.steps.find((s) => s.txHash)?.txHash ?? null;

function toApiOrder(order: Order): ApiOrder {
  const { intent, side } = order;
  return { id: intent.id, side, basketId: intent.bagId, status: STATUS[intent.status], txHash: hashOf(order), failureCode: intent.failureCode, createdAt: intent.createdAt };
}

async function load(admin: SupabaseClient, session: SessionPayload, id: string): Promise<Order> {
  if (z.string().uuid().safeParse(id).success) {
    const bought = await getPurchaseIntentForUser(admin, id, session.userId);
    if (bought.ok) return { side: 'BUY', intent: bought.intent };
    const sold = await getRedeemIntentForUser(admin, id, session.userId);
    if (sold.ok) return { side: 'SELL', intent: sold.intent };
  }
  // Someone else's order reads the same as one that does not exist.
  throw new ApiError('NOT_FOUND', 'Order not found.');
}

/** Reads the chain for an order whose transaction was reported, and books it once it is confirmed. */
async function settle(admin: SupabaseClient, session: SessionPayload, order: Order): Promise<Order> {
  if (order.intent.status !== 'SUBMITTED' && order.intent.status !== 'CONFIRMING' && order.intent.status !== 'PARTIAL_SUCCESS') return order;
  if (order.side === 'BUY') {
    const verified = await verifyExecution(admin, session, order.intent.id);
    return verified.ok ? { side: 'BUY', intent: verified.value } : order;
  }
  const verified = await verifyRedeemExecution(admin, session, order.intent.id);
  return verified.ok ? { side: 'SELL', intent: verified.value } : order;
}

export async function getOrder(admin: SupabaseClient, session: SessionPayload, id: string): Promise<ApiOrder> {
  return toApiOrder(await settle(admin, session, await load(admin, session, id)));
}

export async function reportTransaction(admin: SupabaseClient, session: SessionPayload, id: string, txHash: string): Promise<ApiOrder> {
  let order = await load(admin, session, id);
  // Before a different hash replaces one already reported (a sped-up transaction), the first gets its chance.
  order = await settle(admin, session, order);
  if (hashOf(order)?.toLowerCase() === txHash.toLowerCase()) return toApiOrder(order);
  const { intent } = order;
  if (intent.status !== 'AWAITING_SIGNATURE' && intent.status !== 'SUBMITTED' && intent.status !== 'CONFIRMING') {
    throw new ApiError('ORDER_CLOSED', 'This order takes no transaction any more.', { status: STATUS[intent.status] });
  }

  // A wrong hash would close the order as failed and leave the real trade unrecorded: refuse it when the chain can already tell.
  const expected = intent.composerTransaction ?? ('bagRouterTransaction' in intent ? intent.bagRouterTransaction : null);
  if (!expected) throw new ApiError('ORDER_CLOSED', 'This order has no transaction to report.');
  const seen = await trackComposerTransaction({ txHash, chain: intent.steps[0].sourceChain, recipient: intent.walletAddress, expectedTransaction: expected });
  if (seen.kind === 'FAILED' && seen.failureCode === 'VERIFICATION_FAILED') throw new ApiError('TRANSACTION_MISMATCH', 'This is not the transaction of this order.');

  const steps = intent.steps.map((s) => (s.action === 'SWAP' && s.status !== 'COMPLETED' && s.status !== 'FAILED' ? { ...s, status: 'SUBMITTED' as const, txHash } : s));
  const update = { id: intent.id, from: intent.status, to: intent.status === 'CONFIRMING' ? ('CONFIRMING' as const) : ('SUBMITTED' as const), steps };
  const saved: Order | null =
    order.side === 'BUY'
      ? await updatePurchaseIntentStatus(admin, update).then((i) => i && { side: 'BUY', intent: i })
      : await updateRedeemIntentStatus(admin, update).then((i) => i && { side: 'SELL', intent: i });
  if (!saved) throw new ApiError('TEMPORARILY_UNAVAILABLE', 'The order changed at the same moment. Report the transaction again.');
  return toApiOrder(await settle(admin, session, saved));
}
