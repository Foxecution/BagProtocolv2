import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireSession = vi.fn();
const getCreatorRewardActivities = vi.fn();
const getCreatorPayouts = vi.fn();
vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => true, supabaseAdmin: () => ({}) }));
vi.mock('@/lib/auth/require-session', () => ({ requireSession: () => requireSession() }));
vi.mock('@/lib/server/creator-rewards-repo', () => ({ getCreatorRewardActivities: (...a: unknown[]) => getCreatorRewardActivities(...a) }));
vi.mock('@/lib/server/creator-payouts', () => ({ getCreatorPayouts: (...a: unknown[]) => getCreatorPayouts(...a) }));

import { GET } from '@/app/api/creator/rewards/route';

beforeEach(() => {
  requireSession.mockResolvedValue({ ok: true, session: { userId: 'u1', walletAddress: '0xw' } });
  getCreatorRewardActivities.mockResolvedValue([{ id: 'c', type: 'FORK_ROYALTY', amountQuote: '0.2', bagId: 'b', createdAt: '2026-12-01T00:00:00Z' }]);
  getCreatorPayouts.mockResolvedValue([{ id: 'p', type: 'PERFORMANCE_FEE', amountQuote: '0.1', bagId: 'b', createdAt: '2026-12-02T00:00:00Z', txHash: '0x1', txUrl: null }]);
});

describe('GET /api/creator/rewards', () => {
  it('merges on-chain payouts and older credits, newest first, with an exact total', async () => {
    const body = await (await GET()).json();
    expect(body.rewards.map((r: { id: string; paidOnchain: boolean }) => [r.id, r.paidOnchain])).toEqual([['p', true], ['c', false]]);
    expect(body.totalQuote).toBe('0.3');
    expect(getCreatorRewardActivities.mock.calls[0][1]).toBe('u1');
    expect(getCreatorPayouts.mock.calls[0][1]).toBe('0xw');
  });

  it('requires a session', async () => {
    requireSession.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET()).status).toBe(401);
  });
});
