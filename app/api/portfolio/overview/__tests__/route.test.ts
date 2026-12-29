import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  configured: true,
  requireSession: vi.fn(),
  checkRateLimit: vi.fn(),
  loadEvm: vi.fn(),
  loadStellar: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ isSupabaseConfigured: () => m.configured, supabaseAdmin: () => ({}) }));
vi.mock('@/lib/auth/require-session', () => ({ requireSession: m.requireSession }));
vi.mock('@/lib/server/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: m.checkRateLimit }));
vi.mock('@/lib/server/portfolio/evm-source', () => ({ loadEvmPortfolio: m.loadEvm }));
vi.mock('@/lib/server/portfolio/yield-source', () => ({ loadYieldPortfolio: async () => ({ networks: [], positions: [], yields: [] }) }));
vi.mock('@/lib/server/portfolio/stellar-source', () => ({ isStellarAddress: (v: string) => v === 'GOOD', loadStellarPortfolio: m.loadStellar }));

const { GET } = await import('../route');
const get = async (query = '') => {
  const res = await GET(new Request(`http://bag.test/api/portfolio/overview${query}`));
  return { status: res.status, body: await res.json() };
};
const part = (id: string) => ({ networks: [{ id, name: id, status: 'OK' }], positions: [], yields: [] });
const ids = (body: { networks: { id: string }[] }) => body.networks.map((n) => n.id).sort();

beforeEach(() => {
  vi.clearAllMocks();
  m.configured = true;
  m.requireSession.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: 'Not signed in.' }), { status: 401 }) });
  m.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  m.loadEvm.mockResolvedValue(part('base'));
  m.loadStellar.mockResolvedValue(part('stellar-testnet'));
});

describe('GET /api/portfolio/overview', () => {
  it('only=stellar needs no sign-in and reads nothing else', async () => {
    const r = await get('?stellar=GOOD&only=stellar');
    expect(r.status).toBe(200);
    expect(ids(r.body)).toEqual(['stellar-testnet']);
    expect(m.requireSession).not.toHaveBeenCalled();
    expect(m.loadEvm).not.toHaveBeenCalled();
    expect(m.checkRateLimit).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/:ip:/), expect.anything());
  });

  it('only=stellar works without a database', async () => {
    m.configured = false;
    expect((await get('?stellar=GOOD&only=stellar')).status).toBe(200);
    expect(m.checkRateLimit).not.toHaveBeenCalled();
  });

  it('only=stellar refuses a missing or wrong address, and too many requests', async () => {
    expect((await get('?only=stellar')).status).toBe(400);
    expect((await get('?stellar=BAD&only=stellar')).status).toBe(400);
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
    expect((await get('?stellar=GOOD&only=stellar')).status).toBe(429);
    expect(m.loadStellar).not.toHaveBeenCalled();
  });

  it('without it, an expired session is refused, not answered with Stellar alone', async () => {
    expect((await get('?stellar=GOOD')).status).toBe(401);
    expect(m.loadStellar).not.toHaveBeenCalled();
  });

  it('signed in, every network is read', async () => {
    m.requireSession.mockResolvedValue({ ok: true, session: { userId: 'u', walletAddress: '0x1' } });
    expect(ids((await get('?stellar=GOOD')).body)).toEqual(['base', 'stellar-testnet']);
    expect(ids((await get()).body)).toEqual(['base']);
  });
});
