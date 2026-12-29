import { NextRequest, NextResponse } from 'next/server';
import { automationChain, automationStore } from '@/lib/automation/chain';
import { automationChains } from '@/lib/automation/config';
import { runAutomationPass } from '@/lib/automation/runner';
import { automationBeforeRun } from '@/lib/yield/automation';
import { requireCronSecret } from '@/lib/server/require-cron-secret';
import { runStellarAutopilot } from '@/lib/stellar/autopilot';
import { isSupabaseConfigured, supabaseAdmin } from '@/lib/supabase/server';

// -----------------------------------------------------------------------------
// POST /api/cron/run-automation: one pass over the signed automatic purchases
// and rebalances (lib/automation/runner.ts). Called every 15 minutes by
// supabase/cron.sql. Sends transactions only with
// AUTOMATION_SEND=true, and only inside what each owner signed. Stellar's plans
// live in their contract and run beside the others (lib/stellar/autopilot.ts).
// -----------------------------------------------------------------------------

export const maxDuration = 60;
/** New work stops here, so a pass ends inside the platform's limit; what is left waits for the next one. */
const PASS_MS = 20_000;

const problem = (area: string, e: unknown) => console.error(`[automation${area}]`, (e as Error)?.message?.split('\n')[0]);

async function handle(req: NextRequest) {
  const authError = requireCronSecret(req);
  if (authError) return authError;
  const deadlineMs = Date.now() + PASS_MS;
  const stellarPass = runStellarAutopilot(deadlineMs).catch((e) => {
    problem(':stellar', e);
    return { error: 'The Stellar pass failed.' };
  });
  const [{ status, ...evm }, stellar] = await Promise.all([evmPass(deadlineMs), stellarPass]);
  return NextResponse.json({ ...evm, stellar }, { status });
}

async function evmPass(deadlineMs: number): Promise<{ status: number; [key: string]: unknown }> {
  if (!isSupabaseConfigured()) return { status: 503, error: 'Supabase is not configured on this deployment yet.' };
  const configs = automationChains();
  if (!configs.length) return { status: 200, skipped: 'automation is not configured' };
  try {
    const store = await automationStore();
    const reports = await store.exclusive(async () => {
      const out = [];
      for (const config of configs) {
        const chain = automationChain(config);
        const onAlert = (m: string) => console.warn(`[automation:${config.chain}] ${m}`);
        const beforeRun = await automationBeforeRun(store, chain, onAlert); // idle yield, when switched on
        out.push(await runAutomationPass({ admin: supabaseAdmin(), store, chain, deadlineMs, beforeRun, onAlert }));
      }
      return out;
    });
    return reports ? { status: 200, reports } : { status: 200, skipped: 'another pass is running' };
  } catch (e) {
    problem('', e);
    return { status: 500, error: 'The automation pass failed.' };
  }
}

export const GET = handle;
export const POST = handle;
