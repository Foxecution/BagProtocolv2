import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { getCreatorRewardActivities } from '@/lib/server/creator-rewards-repo';
import { getCreatorPayouts } from '@/lib/server/creator-payouts';
import { SCALE, parseUnsignedDecimal } from '@/lib/domain/basket-protocol/pricing/decimal-math';
import { rawToPlainDecimal } from '@/lib/format';

// -----------------------------------------------------------------------------
// Phase 22 (follow-up) — GET /api/creator/rewards: the signed-in user's own
// fork-royalty + performance-fee earnings, newest first, plus a total.
// Two disjoint sources: fees and royalties RedeemSettlement paid on-chain
// (creator-payouts.ts, `paidOnchain: true`) and the older database credits
// (`activities` rows, claimed from CreatorRewardsVault once settled). A sale
// is only ever in one of them (migration 0054). Read-only.
// -----------------------------------------------------------------------------

export async function GET() {
  if (!isSupabaseConfigured()) {
    return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  }

  const auth = await requireSession();
  if (!auth.ok) return auth.response;

  try {
    const admin = supabaseAdmin();
    const [credits, payouts] = await Promise.all([
      getCreatorRewardActivities(admin, auth.session.userId),
      getCreatorPayouts(admin, auth.session.walletAddress),
    ]);
    const rewards = [...payouts.map((p) => ({ ...p, paidOnchain: true })), ...credits.map((c) => ({ ...c, paidOnchain: false }))].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    );
    const totalQuote = rawToPlainDecimal(
      rewards.reduce((sum, r) => sum + (parseUnsignedDecimal(r.amountQuote) ?? BigInt(0)), BigInt(0)),
      SCALE
    );

    return NextResponse.json({ rewards, totalQuote });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
