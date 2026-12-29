import { requireSignIn } from '@/lib/partner-api/auth';
import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';
import { getOrder, reportBody, reportTransaction } from '@/lib/partner-api/orders';

// GET  /api/v1/orders/:id — where a buy or a sale stands, checked on chain. docs/PARTNER_API.md
// POST /api/v1/orders/:id — reports the transaction the wallet sent, so that BAG records it.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = apiRoute('read', async ({ admin, req, params }) => apiJson(await getOrder(admin, await requireSignIn(req), params.id)));
export const POST = apiRoute('read', async ({ admin, req, params }) => {
  const session = await requireSignIn(req);
  return apiJson(await reportTransaction(admin, session, params.id, (await readBody(req, reportBody)).txHash));
});
export const OPTIONS = preflight;
