import { apiJson, isPartnerApiEnabled, preflight } from '@/lib/partner-api/http';
import { partnerApiOpenApi } from '@/lib/partner-api/openapi';

// GET /api/v1/openapi.json — machine-readable description of the partner API.

export const dynamic = 'force-dynamic';

export function GET(): Response {
  if (!isPartnerApiEnabled()) return apiJson({ error: { code: 'NOT_FOUND', message: 'The BAG partner API is not enabled on this deployment.' } }, { status: 404 });
  return apiJson(partnerApiOpenApi, { headers: { 'Cache-Control': 'public, max-age=300' } });
}
export const OPTIONS = preflight;
