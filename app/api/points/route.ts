import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { isPointsEnabled } from '@/lib/config/points';
import { getUserPoints } from '@/lib/server/points';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// GET /api/points — the signed-in user's own BAG Points (docs/POINTS.md). 404 while the program is off.

export async function GET() {
  if (!isPointsEnabled()) return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(await getUserPoints(supabaseAdmin(), auth.session));
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
