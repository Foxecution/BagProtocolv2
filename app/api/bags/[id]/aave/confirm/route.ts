import { NextRequest, NextResponse } from 'next/server';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { requireSession } from '@/lib/auth/require-session';
import { getBagById } from '@/lib/server/bag-repo';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { AaveZapError, recordAaveZap } from '@/lib/server/aave-zap';

// POST { txHash } — records a sent Aave deposit or withdrawal from its on-chain receipt. The client only names the
// transaction; amounts, assets and owner are read from the pool's own events. 202 while it is not mined yet.

const RATE_LIMIT = { windowSeconds: 60, maxRequests: 30 };

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `aave-confirm:${auth.session.userId}`, RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
  const body = (await req.json().catch(() => null)) as { txHash?: unknown } | null;
  if (typeof body?.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(body.txHash)) return NextResponse.json({ error: 'Expected { txHash }.' }, { status: 400 });
  const bag = await getBagById(admin, id);
  if (!bag) return NextResponse.json({ error: 'Bag not found.' }, { status: 404 });
  try {
    const status = await recordAaveZap(admin, getChainPublicClient, auth.session, bag, body.txHash);
    return NextResponse.json({ status }, { status: status === 'PENDING' ? 202 : 200 });
  } catch (err) {
    if (err instanceof AaveZapError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
