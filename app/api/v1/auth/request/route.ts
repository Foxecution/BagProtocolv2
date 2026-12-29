import { requestSignIn, signInRequestBody } from '@/lib/partner-api/auth';
import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';

// POST /api/v1/auth/request — the text a wallet signs to sign in. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';

export const POST = apiRoute('auth', async ({ req }) => apiJson(await requestSignIn(req, await readBody(req, signInRequestBody))));
export const OPTIONS = preflight;
