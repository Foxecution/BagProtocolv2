import { NextRequest } from 'next/server';
import { withAutomation } from '@/lib/automation/http';
import { fromBigJson } from '@/lib/automation/json';
import { attachPlanYield, detachPlanYield, planYield } from '@/lib/yield/automation';

// /api/bags/:id/automation/:planId/yield: may this plan's purchases be funded from the owner's lending vault?
//   GET what is offered and whether it is on, POST the owner's signed limits, DELETE stop using the vault.

type Ctx = { params: Promise<{ id: string; planId: string }> };

export async function GET(_req: NextRequest, { params }: Ctx) {
  const { id, planId } = await params;
  return withAutomation(id, 'yield-read', 60, (d, s, bagId) => planYield(d, s, bagId, planId));
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const { id, planId } = await params;
  const text = await req.text();
  let body: unknown = null;
  try {
    body = fromBigJson(text);
  } catch {
    // attachPlanYield refuses a missing body
  }
  return withAutomation(id, 'yield', 20, (d, s, bagId) => attachPlanYield(d, s, bagId, planId, body));
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id, planId } = await params;
  return withAutomation(id, 'yield', 20, (d, s, bagId) => detachPlanYield(d, s, bagId, planId));
}
