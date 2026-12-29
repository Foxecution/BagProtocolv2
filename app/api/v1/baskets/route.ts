import { isBagChain } from '@/lib/config/chains';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, listApiBaskets } from '@/lib/partner-api/baskets';
import { apiJson, apiRoute, preflight } from '@/lib/partner-api/http';
import { ApiError } from '@/lib/partner-api/types';

// GET /api/v1/baskets?chain=&limit=&cursor= — public baskets, newest first. docs/PARTNER_API.md

export const dynamic = 'force-dynamic';
const CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|\+00:00)$/;

export const GET = apiRoute('read', async ({ admin, req }) => {
  const query = new URL(req.url).searchParams;
  const chain = query.get('chain') ?? undefined;
  if (chain !== undefined && !isBagChain(chain)) throw new ApiError('INVALID_REQUEST', 'Unknown chain.');
  const limitText = query.get('limit') ?? String(DEFAULT_LIST_LIMIT);
  const limit = /^\d{1,3}$/.test(limitText) ? Number(limitText) : 0;
  if (limit < 1 || limit > MAX_LIST_LIMIT) throw new ApiError('INVALID_REQUEST', `limit must be 1 to ${MAX_LIST_LIMIT}.`);
  // A "+" that was not URL-encoded arrives as a space.
  const cursor = query.get('cursor')?.replace(' ', '+') || undefined;
  if (cursor && !CURSOR.test(cursor)) throw new ApiError('INVALID_REQUEST', 'cursor must be a nextCursor from an earlier answer.');
  return apiJson(await listApiBaskets(admin, { limit, ...(chain ? { chain } : {}), ...(cursor ? { cursor } : {}) }), { headers: { 'Cache-Control': 'public, max-age=30' } });
});
export const OPTIONS = preflight;
