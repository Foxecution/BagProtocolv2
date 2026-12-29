import { NextRequest } from 'next/server';
import { withAutomation } from '@/lib/automation/http';
import { stopPlan } from '@/lib/automation/service';

// POST /api/bags/:id/automation/:planId/stop  the bot stops at once; returns the transaction that ends the plan on chain.

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string; planId: string }> }) {
  const { id, planId } = await params;
  return withAutomation(id, 'stop', 20, (d, s, bagId) => stopPlan(d, s, bagId, planId));
}
