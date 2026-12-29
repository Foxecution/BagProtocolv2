import { NextRequest, NextResponse } from 'next/server';
import { BagError } from '@bagprotocol/stellar';
import { deliverOnStellar } from '@/lib/server/stellar-delivery';
import { checkRateLimit, getClientIp, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isPaidOn } from '@/lib/stellar/arrival';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

export const maxDuration = 60;

const IP_RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };
const HASH = /^0x[0-9a-f]{64}$/i;

/** Brings in a payment made on Base or Arbitrum for a Bag on Stellar, and buys the Bag for whoever the order names. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!isPaidOn(body?.source) || typeof body?.hash !== 'string' || !HASH.test(body.hash)) {
    return NextResponse.json({ error: 'A source network and a payment hash are required.' }, { status: 400 });
  }
  // Without the limiter's database it stays off: every call can cost this server a fee.
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'BAG does not deliver on Stellar here.' }, { status: 503 });
  const limit = await checkRateLimit(supabaseAdmin(), `stellar-deliver:${getClientIp(req)}`, IP_RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
  try {
    const done = await deliverOnStellar(body.source, body.hash);
    return done ? NextResponse.json(done) : NextResponse.json({ error: 'BAG does not deliver on Stellar here.' }, { status: 503 });
  } catch (error) {
    if (error instanceof BagError && error.code === 'INVALID_INPUT') return NextResponse.json({ error: error.message }, { status: 400 });
    console.error('[stellar-deliver]', error);
    return NextResponse.json({ error: 'The purchase could not be finished just now. The money is safe.' }, { status: 502 });
  }
}
