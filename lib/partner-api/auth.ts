import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { issueNonce, siteFromRequest } from '@/lib/auth/nonce';
import { API_TOKEN_TTL_SECONDS, createApiToken, verifyApiToken, type SessionPayload } from '@/lib/auth/session';
import { signInWallet } from '@/lib/auth/wallet-sign-in';
import { account } from './fields';
import { ApiError, type ApiSignIn, type ApiSignInRequest } from './types';

// -----------------------------------------------------------------------------
// Trades are recorded under a wallet, so the wallet proves itself once with a
// signature. The token it gets is good for this API only: it cannot open a
// session on the BAG site, and it cannot move funds.
// -----------------------------------------------------------------------------

export const signInRequestBody = z.object({ account }).strict();
export const signInBody = z.object({ account, nonce: z.string().min(1).max(100), signature: z.string().regex(/^0x[0-9a-fA-F]{2,2048}$/, 'must be a 0x signature') }).strict();

export async function requestSignIn(req: Request, body: z.output<typeof signInRequestBody>): Promise<ApiSignInRequest> {
  return { account: body.account, ...(await issueNonce(body.account, siteFromRequest(req), 'partner-api')) };
}

export async function completeSignIn(admin: SupabaseClient, body: z.output<typeof signInBody>): Promise<ApiSignIn> {
  const result = await signInWallet(admin, { walletAddress: body.account, nonce: body.nonce, signature: body.signature }, 'partner-api');
  if (!result.ok) {
    throw new ApiError('SIGN_IN_FAILED', result.reason === 'NONCE' ? 'This sign-in request expired or was already used. Ask for a new one.' : 'The signature does not match this wallet.');
  }
  const expiresAt = new Date(Date.now() + API_TOKEN_TTL_SECONDS * 1000).toISOString();
  return { account: body.account, token: await createApiToken({ userId: result.user.id, walletAddress: result.user.walletAddress }), expiresAt };
}

export async function requireSignIn(req: Request): Promise<SessionPayload> {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  const session = token ? await verifyApiToken(token) : null;
  if (!session) throw new ApiError('SIGN_IN_REQUIRED', 'Sign the wallet in first, and send its token as a bearer token.');
  return session;
}
