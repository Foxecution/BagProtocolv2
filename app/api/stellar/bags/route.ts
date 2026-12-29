import { NextResponse } from 'next/server';
import { listStellarBags } from '@/lib/server/stellar-bags';

/** GET /api/stellar/bags -> { bags: StellarBagRecord[] }: the newest baskets on Stellar testnet. Public chain data. */
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    return NextResponse.json({ bags: await listStellarBags() }, { headers: { 'Cache-Control': 'public, max-age=15, s-maxage=30' } });
  } catch (err) {
    console.error('stellar bags:', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Bags on Stellar could not be loaded right now.' }, { status: 502 });
  }
}
