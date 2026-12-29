import { requireSignIn } from '@/lib/partner-api/auth';
import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';
import { sellBasket, sellBody } from '@/lib/partner-api/trade';

// POST /api/v1/baskets/:id/sell — the unsigned transaction that sells the basket's assets. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = apiRoute('trade', async ({ admin, req, params }) => {
  const session = await requireSignIn(req);
  return apiJson(await sellBasket(admin, session, params.id, await readBody(req, sellBody)));
});
export const OPTIONS = preflight;
