import { NextResponse } from 'next/server';
import { getBagById } from '@/lib/server/bag-repo';
import { isStrategyId } from '@/lib/server/strategy-api';
import { requireSession } from '@/lib/auth/require-session';
import { checkRateLimit, rateLimitedResponseBody } from '@/lib/server/rate-limit';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';
import { AutomationRefusal } from './build';
import { automationChain, automationStore } from './chain';
import { automationConfig, type AutomationConfig } from './config';
import { toBigJson } from './json';
import type { Deps, Session } from './service';
import { PlanConflictError, type PlanKind } from './store';

// The shell every /api/bags/:id/automation route shares: configured?, signed in?, rate limit, readable errors.

/** Null when nothing automatic is switched on for the Bag's network. No session needed; touches no automation database. */
export async function bagAutomationConfig(bagId: string): Promise<AutomationConfig | null> {
  if (!isStrategyId(bagId) || !isSupabaseConfigured() || !process.env.AUTOMATION_KEEPER_ADDRESS) return null;
  const bag = await getBagById(supabaseAdmin(), bagId);
  return bag && bag.status === 'ACTIVE' ? automationConfig(bag.chain) : null;
}

export const bigJson = (value: unknown, status = 200) => new NextResponse(toBigJson(value), { status, headers: { 'content-type': 'application/json' } });

export const planKind = (v: unknown): PlanKind => {
  if (v !== 'DCA' && v !== 'REBALANCE') throw new AutomationRefusal('kind must be DCA or REBALANCE.', 400);
  return v;
};

export async function withAutomation(bagIdRaw: string, action: string, perMinute: number, fn: (deps: Deps, session: Session, bagId: string) => Promise<unknown>): Promise<NextResponse> {
  const bagId = bagIdRaw.toLowerCase();
  try {
    const config = await bagAutomationConfig(bagId);
    if (!config) return NextResponse.json({ error: 'Automation is not available for this Bag.' }, { status: 404 });
    const auth = await requireSession();
    if (!auth.ok) return auth.response;
    const admin = supabaseAdmin();
    const limit = await checkRateLimit(admin, `automation-${action}:${auth.session.userId}`, { windowSeconds: 60, maxRequests: perMinute });
    if (!limit.allowed) return NextResponse.json(rateLimitedResponseBody(limit.retryAfterSeconds), { status: 429 });
    return bigJson(await fn({ admin, store: await automationStore(), chain: automationChain(config) }, auth.session, bagId));
  } catch (e) {
    if (e instanceof AutomationRefusal) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof PlanConflictError) return NextResponse.json({ error: e.message }, { status: 409 });
    console.error(`[automation:${action}]`, (e as Error)?.name, (e as Error)?.message?.split('\n')[0].replace(/https?:\/\/\S+/g, '<url>'));
    return NextResponse.json({ error: 'This did not work right now. Try again in a moment.' }, { status: 503 });
  }
}
