import { getApiBasket } from '@/lib/partner-api/baskets';
import { apiJson, apiRoute, preflight } from '@/lib/partner-api/http';

// GET /api/v1/baskets/:id — one public basket. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';

export const GET = apiRoute('read', async ({ admin, params }) => apiJson(await getApiBasket(admin, params.id), { headers: { 'Cache-Control': 'public, max-age=30' } }));
export const OPTIONS = preflight;
