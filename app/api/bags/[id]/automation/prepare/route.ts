import { NextRequest } from 'next/server';
import { planKind, withAutomation } from '@/lib/automation/http';
import { preparePlan } from '@/lib/automation/service';

// POST /api/bags/:id/automation/prepare  { kind, limits } → the exact terms to sign and the exact approvals. Stores nothing.

export const maxDuration = 60;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = ((await req.json().catch(() => null)) ?? {}) as { kind?: unknown; limits?: unknown };
  return withAutomation(id, 'prepare', 10, (d, s, bagId) => preparePlan(d, s, bagId, planKind(body.kind), body.limits));
}
