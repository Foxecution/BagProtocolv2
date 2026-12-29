import { createHash, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { checkRateLimit, getClientIp } from '@/lib/server/rate-limit';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { API_ERROR_STATUS, ApiError } from './types';

// -----------------------------------------------------------------------------
// Shared HTTP rules of /api/v1: off unless enabled, callable from any origin,
// never reads a cookie (a wallet's own sign-in travels as a bearer token,
// auth.ts), one error shape, rate limits per caller.
//
// Anyone may call without a key at a low rate. A partner key only raises the
// limits: it identifies an app, authorizes nothing about a user's funds, and is
// stored here as a SHA-256 hash.
// -----------------------------------------------------------------------------

const MAX_BODY_BYTES = 16 * 1024;
const WINDOW_SECONDS = 60;
export const LIMITS = {
  read: { anonymous: 60, partner: 600 },
  trade: { anonymous: 10, partner: 60 },
  auth: { anonymous: 20, partner: 120 },
} as const;
/** All API callers together. Quotes share the app's routing quota, so partners cannot use it up for BAG's own users. */
export const TOTAL_TRADE_LIMIT = 120;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
  'Access-Control-Expose-Headers': 'Retry-After',
  'Access-Control-Max-Age': '86400',
};

export const isPartnerApiEnabled = () => process.env.BAG_PARTNER_API_ENABLED === 'true';

export function apiJson(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return Response.json(body, { status: init.status ?? 200, headers: { ...CORS, 'Cache-Control': 'no-store', ...init.headers } });
}

function errorResponse(err: unknown): Response {
  if (!(err instanceof ApiError)) {
    console.error('[partner-api]', err);
    return errorResponse(new ApiError('INTERNAL', 'Something went wrong on our side.'));
  }
  const retry = err.details?.retryAfterSeconds;
  return apiJson(
    { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
    { status: API_ERROR_STATUS[err.code], ...(typeof retry === 'number' ? { headers: { 'Retry-After': String(retry) } } : {}) }
  );
}

/** BAG_PARTNER_API_KEYS: `name:sha256hex` entries separated by commas. */
export function partnerFor(key: string): string | null {
  const given = createHash('sha256').update(key).digest();
  let match: string | null = null;
  for (const entry of (process.env.BAG_PARTNER_API_KEYS ?? '').split(',')) {
    const [name, hash] = entry.trim().split(':');
    if (!name || !/^[0-9a-f]{64}$/i.test(hash ?? '')) continue;
    if (timingSafeEqual(given, Buffer.from(hash, 'hex'))) match = name;
  }
  return match;
}

async function limitCaller(admin: SupabaseClient, req: Request, kind: keyof typeof LIMITS): Promise<void> {
  const key = req.headers.get('x-api-key');
  const partner = key ? partnerFor(key) : null;
  if (key && !partner) throw new ApiError('INVALID_API_KEY', 'Unknown API key.');
  const check = async (bucket: string, maxRequests: number) => {
    const result = await checkRateLimit(admin, bucket, { windowSeconds: WINDOW_SECONDS, maxRequests });
    if (!result.allowed) throw new ApiError('RATE_LIMITED', 'Too many requests. Try again shortly.', { retryAfterSeconds: result.retryAfterSeconds });
  };
  // The caller's own limit first, so one blocked caller does not eat into the shared one.
  await check(`partner-api:${kind}:${partner ? `key:${partner}` : `ip:${getClientIp(req)}`}`, LIMITS[kind][partner ? 'partner' : 'anonymous']);
  if (kind === 'trade') await check('partner-api:trade:all', TOTAL_TRADE_LIMIT);
}

type Context = { params: Promise<Record<string, string>> };
type Handler = (args: { admin: SupabaseClient; req: Request; params: Record<string, string> }) => Promise<Response>;

export function apiRoute(kind: keyof typeof LIMITS, handler: Handler) {
  return async (req: Request, context: Context): Promise<Response> => {
    try {
      if (!isPartnerApiEnabled()) throw new ApiError('NOT_FOUND', 'The BAG partner API is not enabled on this deployment.');
      if (!isSupabaseConfigured()) throw new ApiError('TEMPORARILY_UNAVAILABLE', 'The BAG partner API is not configured on this deployment.');
      const admin = supabaseAdmin();
      await limitCaller(admin, req, kind);
      return await handler({ admin, req, params: (await context.params) ?? {} });
    } catch (err) {
      return errorResponse(err);
    }
  };
}

export const preflight = () => new Response(null, { status: 204, headers: CORS });

export async function readBody<T extends z.ZodTypeAny>(req: Request, schema: T): Promise<z.output<T>> {
  if (Number(req.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) throw new ApiError('BODY_TOO_LARGE', 'Request body too large.');
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new ApiError('BODY_TOO_LARGE', 'Request body too large.');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError('INVALID_REQUEST', 'The body must be valid JSON.');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError('INVALID_REQUEST', 'The request is not valid.', { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  return parsed.data;
}
