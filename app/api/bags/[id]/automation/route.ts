import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { bagAutomationConfig, planKind, withAutomation } from '@/lib/automation/http';
import { fromBigJson } from '@/lib/automation/json';
import { planView, submitPlan } from '@/lib/automation/service';

// GET  /api/bags/:id/automation  what is available for this Bag, and the signed-in investor's own plans.
// POST /api/bags/:id/automation  stores a signed plan ({ kind, authorization, signature }). docs/AUTOMATION.md.

export const maxDuration = 60;

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const config = await bagAutomationConfig(id.toLowerCase()).catch(() => null);
  const available = { dca: !!config?.dca, rebalance: !!config?.rebalance, chainId: config?.chainId ?? null, symbol: config?.stable.symbol ?? null };
  if (!config || !(await getSession())) return NextResponse.json({ available, plans: [] });
  return withAutomation(id, 'list', 60, async (d, s, bagId) => {
    // Every active plan, and the latest ended one of each kind.
    const plans = await d.store.forUser(s.userId, bagId);
    const shown = plans.filter((p, i) => p.active || plans.findIndex((q) => q.kind === p.kind) === i);
    return { available, plans: await Promise.all(shown.map((p) => planView(d, p))) };
  });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const text = await req.text();
  return withAutomation(id, 'submit', 6, async (d, s, bagId) => {
    const body = readBody(text);
    return { plan: await planView(d, await submitPlan(d, s, bagId, planKind(body.kind), body.authorization, body.signature)) };
  });
}

function readBody(text: string): { kind?: unknown; authorization?: unknown; signature?: unknown } {
  if (text.length > 100_000) return {};
  try {
    return fromBigJson<Record<string, unknown> | null>(text) ?? {};
  } catch {
    return {};
  }
}
