import { NextRequest, NextResponse } from 'next/server';
import { BagError } from '@bagprotocol/stellar';
import { deliverOnStellar } from '@/lib/server/stellar-delivery';
import { checkRateLimit, getClientIp, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isPaidOn } from '@/lib/stellar/arrival';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

export const maxDuration = 60;

// Closed when the counter cannot be read: every delivery can cost this server a fee.
const IP_RATE_LIMIT = { windowSeconds: 60, maxRequests: 20, failClosed: true };
/** One payment, whoever asks and from however many addresses. The buyer's page asks at most every four seconds. */
const PAYMENT_RATE_LIMIT = { windowSeconds: 60, maxRequests: 16, failClosed: true };
/** Transactions this server pays for in an hour, all payments together. Beyond it the buyer's own wallet is asked. */
const FEE_BUDGET = { windowSeconds: 3600, maxRequests: 200, failClosed: true };
const HASH = /^0x[0-9a-f]{64}$/i;

/** Brings in a payment made on Base or Arbitrum for a Bag on Stellar, and buys the Bag for whoever the order names. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!isPaidOn(body?.source) || typeof body?.hash !== 'string' || !HASH.test(body.hash)) {
    return NextResponse.json({ error: 'A source network and a payment hash are required.' }, { status: 400 });
  }
  // Without the limiter's database it stays off: every call can cost this server a fee.
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'BAG does not deliver on Stellar here.' }, { status: 503 });
  const admin = supabaseAdmin();
  const byCaller = await checkRateLimit(admin, `stellar-deliver:${getClientIp(req)}`, IP_RATE_LIMIT);
  const limit = byCaller.allowed ? await checkRateLimit(admin, `stellar-deliver:payment:${body.source}:${body.hash.toLowerCase()}`, PAYMENT_RATE_LIMIT) : byCaller;
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
  try {
    const done = await deliverOnStellar(body.source, body.hash, { mayPay: async () => (await checkRateLimit(admin, 'stellar-deliver:fees', FEE_BUDGET)).allowed });
    return done ? NextResponse.json(done) : NextResponse.json({ error: 'BAG does not deliver on Stellar here.' }, { status: 503 });
  } catch (error) {
    if (error instanceof BagError && error.code === 'INVALID_INPUT') return NextResponse.json({ error: error.message }, { status: 400 });
    console.error('[stellar-deliver]', error);
    return NextResponse.json({ error: 'The purchase could not be finished just now. The money is safe.' }, { status: 502 });
  }
}
