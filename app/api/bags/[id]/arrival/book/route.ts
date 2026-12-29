import { NextRequest, NextResponse } from 'next/server';
import { isHex } from 'viem';
import { requireSession } from '@/lib/auth/require-session';
import { ArrivalError, bookArrival } from '@/lib/server/arrival-purchase';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// POST /api/bags/:id/arrival/book { txHash, order } -> { booked: true }
// Adds a purchase that BagArrival carried out to the signed-in wallet's position. Everything is read from the chain;
// the same transaction is added once. 503: try again in a moment. 422: it will not work.

const RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `arrival-book:${auth.session.userId}`, RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });

  const body = (await req.json().catch(() => null)) as { txHash?: unknown; order?: unknown } | null;
  if (typeof body?.txHash !== 'string' || !isHex(body.order) || body.order.length > 40_000) return NextResponse.json({ error: 'Expected { txHash: string, order: string }.' }, { status: 400 });
  try {
    await bookArrival(admin, auth.session, (await params).id, body.txHash, body.order);
    return NextResponse.json({ booked: true });
  } catch (error) {
    if (error instanceof ArrivalError) return NextResponse.json({ error: error.message }, { status: error.retry ? 503 : 422 });
    console.error('[arrival] could not book', body.txHash, error);
    return NextResponse.json({ error: 'It could not be added to your portfolio just now.' }, { status: 503 });
  }
}
