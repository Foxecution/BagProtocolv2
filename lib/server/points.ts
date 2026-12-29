import type { SupabaseClient } from '@supabase/supabase-js';
import { parseDec } from '@/lib/domain/basket-protocol/accounting/decimal';
import { creatorPoints, holdingPoints, pairKey, type CreatorEarning } from '@/lib/domain/points/points';
import { getCreatorPayouts } from '@/lib/server/creator-payouts';
import { listAllLedgerEventsForPosition } from '@/lib/server/ledger-repo';

// Loads what lib/domain/points/points.ts needs. Read-only.

export interface UserPoints {
  /** Whole points, rounded down. */
  total: number;
  holding: number;
  creator: number;
}

const ONE = parseDec('1');
const whole = (scaled: bigint) => Number(scaled / ONE);

export async function getUserPoints(admin: SupabaseClient, user: { userId: string; walletAddress: string }, now = Date.now()): Promise<UserPoints> {
  const [positions, payouts] = await Promise.all([
    admin.from('bag_investor_positions').select('bag_id').eq('user_id', user.userId),
    getCreatorPayouts(admin, user.walletAddress),
  ]);
  if (positions.error) throw new Error(positions.error.message);

  const heldBy = async (userId: string, bagId: string) => holdingPoints(await listAllLedgerEventsForPosition(admin, userId, bagId), now);

  let holding = BigInt(0);
  for (const p of (positions.data ?? []) as { bag_id: string }[]) holding += await heldBy(user.userId, p.bag_id);

  const intentOf = (payoutId: string) => payoutId.split(':')[0];
  const intentIds = [...new Set(payouts.map((p) => intentOf(p.id)))];
  const investorOf = new Map<string, string>();
  // In batches: the ids travel in the request URL.
  for (let i = 0; i < intentIds.length; i += 100) {
    const { data, error } = await admin.from('redeem_intents').select('id,user_id').in('id', intentIds.slice(i, i + 100));
    if (error) throw new Error(error.message);
    for (const r of (data ?? []) as { id: string; user_id: string }[]) investorOf.set(r.id, r.user_id);
  }
  const earnings: CreatorEarning[] = payouts.flatMap((p) => {
    const investorId = investorOf.get(intentOf(p.id));
    return investorId ? [{ bagId: p.bagId, investorId, amountQuote: p.amountQuote }] : [];
  });
  const caps = new Map<string, bigint>();
  for (const e of earnings) if (!caps.has(pairKey(e))) caps.set(pairKey(e), await heldBy(e.investorId, e.bagId));
  const creator = creatorPoints(earnings, user.userId, caps);

  return { total: whole(holding + creator), holding: whole(holding), creator: whole(creator) };
}
