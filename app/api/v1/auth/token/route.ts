import { completeSignIn, signInBody } from '@/lib/partner-api/auth';
import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';

// POST /api/v1/auth/token — exchanges the signature for a 24-hour token. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';

export const POST = apiRoute('auth', async ({ admin, req }) => apiJson(await completeSignIn(admin, await readBody(req, signInBody))));
export const OPTIONS = preflight;
