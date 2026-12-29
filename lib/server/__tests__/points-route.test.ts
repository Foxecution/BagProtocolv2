import { afterEach, describe, expect, it, vi } from 'vitest';

const getUserPoints = vi.hoisted(() => vi.fn(async () => ({ total: 3, holding: 2, creator: 1 })));
vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => true, supabaseAdmin: () => ({}) }));
vi.mock('@/lib/auth/require-session', () => ({ requireSession: async () => ({ ok: true, session: { userId: 'u1', walletAddress: '0xw' } }) }));
vi.mock('@/lib/server/points', () => ({ getUserPoints }));

import { GET } from '@/app/api/points/route';

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/points', () => {
  it('is off unless the flag is exactly "true"', async () => {
    for (const v of ['', 'false', '1']) {
      vi.stubEnv('BAG_POINTS_ENABLED', v);
      expect((await GET()).status).toBe(404);
    }
    expect(getUserPoints).not.toHaveBeenCalled();
  });

  it("returns the signed-in user's own points when on", async () => {
    vi.stubEnv('BAG_POINTS_ENABLED', 'true');
    expect(await (await GET()).json()).toEqual({ total: 3, holding: 2, creator: 1 });
    expect(getUserPoints).toHaveBeenCalledWith({}, { userId: 'u1', walletAddress: '0xw' });
  });
});
