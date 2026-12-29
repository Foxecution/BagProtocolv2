import { NextRequest, NextResponse } from 'next/server';
import { createSessionToken, setSessionCookie } from '@/lib/auth/session';
import { signInWallet, type WalletSignInResult } from '@/lib/auth/wallet-sign-in';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { checkRateLimit, getClientIp, rateLimitedResponseBody } from '@/lib/server/rate-limit';

const VERIFY_RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
/** Contract wallets sign with more than one 65-byte signature; the bound keeps the check cheap. */
const SIGNATURE_RE = /^0x[a-fA-F0-9]{1,16384}$/;

export async function POST(req: NextRequest) {
  if (!isSupabaseConfigured()) {
    return NextResponse.json(
      { error: 'Supabase is not configured on this deployment yet.' },
      { status: 503 }
    );
  }

  const body = await req.json().catch(() => null);
  const walletAddress = typeof body?.walletAddress === 'string' ? body.walletAddress : null;
  const signature = typeof body?.signature === 'string' ? body.signature : null;
  const nonce = typeof body?.nonce === 'string' ? body.nonce : null;

  if (!walletAddress || !ADDRESS_RE.test(walletAddress) || !signature || !SIGNATURE_RE.test(signature) || !nonce) {
    return NextResponse.json(
      { error: 'walletAddress, signature and nonce are all required.' },
      { status: 400 }
    );
  }

  const ip = getClientIp(req);
  const limit = await checkRateLimit(supabaseAdmin(), `verify:ip:${ip}`, VERIFY_RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });

  let signIn: WalletSignInResult;
  try {
    signIn = await signInWallet(supabaseAdmin(), { walletAddress, nonce, signature });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
  if (!signIn.ok) {
    return NextResponse.json(
      {
        error:
          signIn.reason === 'NONCE'
            ? 'Sign-in request expired or was already used. Request a new one and try again.'
            : 'Signature does not match this wallet.',
      },
      { status: 401 }
    );
  }
  const { user } = signIn;

  try {
    const token = await createSessionToken({ userId: user.id, walletAddress: user.walletAddress });
    await setSessionCookie(token);
  } catch (err) {
    // e.g. SESSION_SECRET missing or too short — a JSON error the client can
    // show, instead of an HTML 500 page it cannot parse.
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }

  return NextResponse.json({
    user: { id: user.id, walletAddress: user.walletAddress, displayName: user.displayName },
  });
}
