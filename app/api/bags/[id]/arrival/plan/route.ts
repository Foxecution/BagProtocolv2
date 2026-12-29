import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { ArrivalError, planArrival } from '@/lib/server/arrival-purchase';
import { purchaseExecutionErrorResponse } from '@/lib/server/purchase-intent-http';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// POST /api/bags/:id/arrival/plan { amountRaw } -> { order, vault }
// An order that buys this Bag for the signed-in wallet with money on its way from another network. Writes nothing.

// Two plans per price shown, and one more round when it is confirmed.
const RATE_LIMIT = { windowSeconds: 60, maxRequests: 40 };

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `arrival-plan:${auth.session.userId}`, RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });

  const amountRaw = ((await req.json().catch(() => null)) as { amountRaw?: unknown } | null)?.amountRaw;
  if (typeof amountRaw !== 'string' || !/^[1-9]\d{0,29}$/.test(amountRaw)) return NextResponse.json({ error: 'Expected { amountRaw: string }.' }, { status: 400 });
  try {
    const plan = await planArrival(admin, auth.session, (await params).id, BigInt(amountRaw));
    return plan.ok ? NextResponse.json(plan.value) : purchaseExecutionErrorResponse(plan.error);
  } catch (error) {
    if (error instanceof ArrivalError) return NextResponse.json({ error: error.message }, { status: error.retry ? 503 : 422 });
    throw error;
  }
}
