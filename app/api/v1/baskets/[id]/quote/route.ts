import { apiJson, apiRoute, preflight, readBody } from '@/lib/partner-api/http';
import { quoteBasket, quoteBody } from '@/lib/partner-api/trade';

// POST /api/v1/baskets/:id/quote — an estimate to show before a wallet is connected. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';

export const POST = apiRoute('trade', async ({ admin, req, params }) => apiJson(await quoteBasket(admin, params.id, await readBody(req, quoteBody))));
export const OPTIONS = preflight;
