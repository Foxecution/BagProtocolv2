import { NextRequest, NextResponse } from 'next/server';
import { automationChain, automationStore } from '@/lib/automation/chain';
import { automationChains } from '@/lib/automation/config';
import { runAutomationPass } from '@/lib/automation/runner';
import { requireCronSecret } from '@/lib/server/require-cron-secret';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// -----------------------------------------------------------------------------
// POST /api/cron/run-automation: one pass over the signed automatic purchases
// and rebalances (lib/automation/runner.ts). Called every 15 minutes by
// netlify/functions/run-automation.mts. Sends transactions only with
// AUTOMATION_SEND=true, and only inside what each owner signed.
// -----------------------------------------------------------------------------

export const maxDuration = 60;
/** New work stops here, so a pass ends inside the platform's limit; what is left waits for the next one. */
const PASS_MS = 20_000;

async function handle(req: NextRequest) {
  const authError = requireCronSecret(req);
  if (authError) return authError;
  if (!isSupabaseConfigured()) return NextResponse.json({ error: 'Supabase is not configured on this deployment yet.' }, { status: 503 });
  const configs = automationChains();
  if (!configs.length) return NextResponse.json({ skipped: 'automation is not configured' });
  try {
    const store = await automationStore();
    const deadlineMs = Date.now() + PASS_MS;
    const reports = await store.exclusive(async () => {
      const out = [];
      for (const config of configs) {
        out.push(await runAutomationPass({ admin: supabaseAdmin(), store, chain: automationChain(config), deadlineMs, onAlert: (m) => console.warn(`[automation:${config.chain}] ${m}`) }));
      }
      return out;
    });
    return NextResponse.json(reports ? { reports } : { skipped: 'another pass is running' });
  } catch (e) {
    console.error('[automation]', (e as Error)?.message?.split('\n')[0]);
    return NextResponse.json({ error: 'The automation pass failed.' }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
