import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { buildOverview } from '@/lib/portfolio/summary';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { loadEvmPortfolio } from '@/lib/server/portfolio/evm-source';
import { loadYieldPortfolio } from '@/lib/server/portfolio/yield-source';

// -----------------------------------------------------------------------------
// GET /api/portfolio/overview — the signed-in user's baskets, interest and
// profit/loss on every network (lib/portfolio/types.ts describes the answer).
//
//   ?stellar=G…  also read this Stellar address. Public chain data, read-only;
//                it is not tied to the session and nothing about it is stored.
//
// Each source reports its own failure as a network with status ERROR, so one
// network being down never hides the others or reads as an empty wallet.
// -----------------------------------------------------------------------------

const RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };

export async function GET(req: Request) {
  if (!isSupabaseConfigured()) {
    return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  }
  const auth = await requireSession();
  if (!auth.ok) return auth.response;

  const stellar = new URL(req.url).searchParams.get('stellar');
  // Loaded only when asked for: the Stellar SDK is large and most requests have no Stellar address.
  const stellarSource = stellar === null ? null : await import('@/lib/server/portfolio/stellar-source');
  if (stellar !== null && !stellarSource?.isStellarAddress(stellar)) return NextResponse.json({ error: 'That is not a valid Stellar address.' }, { status: 400 });

  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `portfolio-overview:${auth.session.userId}`, RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });

  const parts = await Promise.all([
    loadEvmPortfolio(admin, auth.session),
    loadYieldPortfolio(auth.session),
    ...(stellar && stellarSource ? [stellarSource.loadStellarPortfolio(stellar)] : []),
  ]);
  return NextResponse.json(buildOverview(parts, new Date().toISOString()));
}
