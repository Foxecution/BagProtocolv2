import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/require-session';
import { automationChain, automationStore } from '@/lib/automation/chain';
import { automationChains } from '@/lib/automation/config';
import { bigJson } from '@/lib/automation/http';
import { portfolioPlans } from '@/lib/automation/portfolio';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// GET /api/portfolio/plans: the signed-in user's automatic plans on every EVM network. Stopping one goes through
// /api/bags/:id/automation. Plans on Stellar are public contract data and are read by the browser itself.

export const maxDuration = 60;

export async function GET() {
  const configs = automationChains();
  if (!isSupabaseConfigured() || configs.length === 0) return NextResponse.json({ plans: [], unavailable: [] });
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const admin = supabaseAdmin();
  const limit = await checkRateLimit(admin, `portfolio-plans:${auth.session.userId}`, { windowSeconds: 60, maxRequests: 30 });
  if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
  try {
    const chains = new Map(configs.map((c) => [c.chain as string, automationChain(c)]));
    return bigJson(
      await portfolioPlans(
        {
          store: await automationStore(),
          chainOf: (chain) => chains.get(chain) ?? null,
          bagNames: async (ids) => {
            const { data } = await admin.from('bags').select('id,name').in('id', ids);
            return new Map((data ?? []).map((b) => [String(b.id), String(b.name)]));
          },
        },
        auth.session.userId,
      ),
    );
  } catch (e) {
    console.error('[portfolio-plans]', (e as Error)?.name);
    return NextResponse.json({ error: 'Your automatic plans could not be read right now.' }, { status: 503 });
  }
}
