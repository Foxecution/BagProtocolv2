import { requireSignIn } from '@/lib/partner-api/auth';
import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';
import { buyBasket, buyBody } from '@/lib/partner-api/trade';

// POST /api/v1/baskets/:id/buy — the unsigned transaction that buys the basket. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = apiRoute('trade', async ({ admin, req, params }) => {
  const session = await requireSignIn(req);
  return apiJson(await buyBasket(admin, session, params.id, await readBody(req, buyBody)));
});
export const OPTIONS = preflight;
