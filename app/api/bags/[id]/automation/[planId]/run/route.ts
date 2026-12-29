import { NextRequest } from 'next/server';
import { withAutomation } from '@/lib/automation/http';
import { runPlanNow } from '@/lib/automation/service';

// POST /api/bags/:id/automation/:planId/run  the due run as a transaction the owner sends without the bot.

export const maxDuration = 60;

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string; planId: string }> }) {
  const { id, planId } = await params;
  return withAutomation(id, 'run', 6, async (d, s, bagId) => ({ transaction: await runPlanNow(d, s, bagId, planId) }));
}
