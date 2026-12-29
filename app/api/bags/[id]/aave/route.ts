import { NextRequest, NextResponse } from 'next/server';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { requireSession } from '@/lib/auth/require-session';
import { getBagById } from '@/lib/server/bag-repo';
import { listAssets } from '@/lib/server/asset-repo';
import { getDisplayPriceProvider } from '@/lib/server/price-provider';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { AaveZapError, getAavePosition, prepareAaveZap } from '@/lib/server/aave-zap';
import { DEC_SCALE, formatDec, mulDiv, parseDec, rawToDecimalString } from '@/lib/domain/basket-protocol/accounting/decimal';
import type { ChainId } from '@/types/basket-protocol';

// The signed-in user's Aave deposits for one Bag (lib/server/aave-zap.ts).
//   GET                                          -> per asset: market, yield, deposited, earned, what can move now
//   POST { action: 'DEPOSIT' | 'WITHDRAW', assets?: address[] } -> the one transaction for the wallet to sign

const RATE_LIMIT = { windowSeconds: 60, maxRequests: 20 };
const priceProvider = getDisplayPriceProvider();
type Params = { params: Promise<{ id: string }> };

const usd = (raw: string | null, decimals: number, price: string | null) =>
  raw === null || price === null ? null : formatDec(mulDiv(parseDec(rawToDecimalString(raw, decimals)), parseDec(price), BigInt(10) ** BigInt(DEC_SCALE)));

function failure(err: unknown) {
  if (err instanceof AaveZapError) return NextResponse.json({ error: err.message }, { status: err.status });
  console.error('[aave]', err);
  return NextResponse.json({ error: 'The network could not be read just now. Nothing was sent; try again in a moment.' }, { status: 502 });
}

export async function GET(_req: NextRequest, { params }: Params) {
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const admin = supabaseAdmin();
  const bag = await getBagById(admin, id);
  if (!bag) return NextResponse.json({ error: 'Bag not found.' }, { status: 404 });
  try {
    const assets = await getAavePosition(admin, getChainPublicClient, auth.session, bag);
    const symbols = new Map((await listAssets(admin, { chain: bag.chain })).map((a) => [a.address.toLowerCase(), a.symbol]));
    const views = await Promise.all(
      assets.map(async (a) => {
        const price = await priceProvider
          .getPrice({ chain: bag.chain as ChainId, address: a.address })
          .then((p) => (/^\d+(\.\d+)?$/.test(p.price) ? p.price : null))
          .catch(() => null);
        return {
          ...a,
          symbol: symbols.get(a.address) ?? a.symbol ?? '?',
          depositableUsd: usd(a.depositableRaw, a.decimals, price),
          depositedUsd: usd(a.depositedRaw, a.decimals, price),
          earnedUsd: usd(a.earnedRaw, a.decimals, price),
        };
      })
    );
    return NextResponse.json({ chain: bag.chain, assets: views });
  } catch (err) {
    return failure(err);
  }
}

export async function POST(req: NextRequest, { params }: Params) {
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `aave-zap:${auth.session.userId}`, RATE_LIMIT);
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });

  const body = (await req.json().catch(() => null)) as { action?: unknown; assets?: unknown } | null;
  const assets = body?.assets;
  if ((body?.action !== 'DEPOSIT' && body?.action !== 'WITHDRAW') || (assets !== undefined && !(Array.isArray(assets) && assets.length <= 50 && assets.every((a) => typeof a === 'string')))) {
    return NextResponse.json({ error: "Expected { action: 'DEPOSIT' | 'WITHDRAW', assets?: string[] }." }, { status: 400 });
  }
  const bag = await getBagById(admin, id);
  if (!bag) return NextResponse.json({ error: 'Bag not found.' }, { status: 404 });
  try {
    return NextResponse.json(await prepareAaveZap(admin, getChainPublicClient, auth.session, bag, body.action, assets as string[] | undefined));
  } catch (err) {
    return failure(err);
  }
}
