import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { buildOverview } from '@/lib/portfolio/summary';
import { checkRateLimit, getClientIp, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { loadEvmPortfolio } from '@/lib/server/portfolio/evm-source';
import { loadYieldPortfolio } from '@/lib/server/portfolio/yield-source';

// -----------------------------------------------------------------------------
// GET /api/portfolio/overview — the signed-in user's baskets, interest and
// profit/loss on every network (lib/portfolio/types.ts describes the answer).
//
//   ?stellar=G…  also read this Stellar address. Public chain data, read-only;
//                it is not tied to the session and nothing about it is stored.
//   &only=stellar  read nothing else, and need no sign-in or database: for
//                someone with just a Stellar wallet. Asked for explicitly, so an
//                expired session is still a 401, never a shorter portfolio.
//
// Each source reports its own failure as a network with status ERROR, so one
// network being down never hides the others or reads as an empty wallet.
// -----------------------------------------------------------------------------

const RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };

async function stellarOnly(req: Request, address: string | null) {
  const { isStellarAddress, loadStellarPortfolio } = await import('@/lib/server/portfolio/stellar-source');
  if (!address || !isStellarAddress(address)) return NextResponse.json({ error: 'That is not a valid Stellar address.' }, { status: 400 });
  if (isSupabaseConfigured()) {
    const limit = await checkRateLimit(supabaseAdmin(), `portfolio-overview:ip:${getClientIp(req)}`, RATE_LIMIT);
    if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
  }
  return NextResponse.json(buildOverview([await loadStellarPortfolio(address)], new Date().toISOString()));
}

export async function GET(req: Request) {
  const query = new URL(req.url).searchParams;
  const stellar = query.get('stellar');
  if (query.get('only') === 'stellar') return stellarOnly(req, stellar);

  if (!isSupabaseConfigured()) {
    return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  }
  const auth = await requireSession();
  if (!auth.ok) return auth.response;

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
