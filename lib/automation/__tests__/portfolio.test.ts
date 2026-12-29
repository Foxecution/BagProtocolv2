import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutomationChain } from '../chain';
import type { AutomationStore, Plan } from '../store';

vi.mock('../service', () => ({ planView: async (d: { chain: { revoked: boolean | null } }, p: Plan) => ({ id: p.id, kind: p.kind, active: p.active, revoked: p.active ? null : d.chain.revoked }) }));
const { portfolioPlans } = await import('../portfolio');

const plan = (id: string, over: Partial<Plan> = {}) => ({ id, kind: 'DCA', chain: 'base', bagId: 'b1', executor: '0xe', active: true, state: 'DUE', authorization: { owner: '0xo' }, ...over }) as unknown as Plan;
const chain = (revoked: boolean | null = null, read?: (c: { functionName: string }) => unknown) =>
  ({
    revoked,
    config: { stable: { address: '0xs', symbol: 'USDC', decimals: 6 } },
    publicClient: { readContract: async (c: { functionName: string }) => (read ? read(c) : c.functionName === 'allowance' ? BigInt(40_500_000) : { lastRunAt: BigInt(1_798_000_000) }) },
  }) as unknown as AutomationChain;
const run = (plans: Plan[], c: AutomationChain | null = chain()) =>
  portfolioPlans({ store: { forUser: async () => plans } as unknown as AutomationStore, chainOf: () => c, bagNames: async () => new Map([['b1', 'Blue Chips']]) }, 'u');

afterEach(() => vi.restoreAllMocks());

describe('portfolioPlans', () => {
  it('shows a running plan with its bag, last run and what may still be taken from the wallet', async () => {
    const { plans } = await run([plan('1')]);
    expect(plans).toMatchObject([{ bagName: 'Blue Chips', lastRunAt: 1_798_000_000, allowances: [{ symbol: 'USDC', amount: '40.5' }] }]);
  });

  it('keeps a stopped plan in sight until its permission has ended on chain', async () => {
    const stopped = plan('1', { active: false, state: 'STOPPED' });
    expect((await run([stopped], chain(false))).plans).toHaveLength(1);
    expect((await run([stopped], chain(null))).plans).toHaveLength(1);
    expect((await run([stopped], chain(true))).plans).toHaveLength(0);
    expect((await run([plan('2', { active: false, state: 'COMPLETED' })])).plans).toHaveLength(0);
  });

  it('says a number could not be read instead of showing zero, and names a network that is out', async () => {
    const broken = await run([plan('1')], chain(null, () => { throw new Error('rpc'); }));
    expect(broken.plans[0]).toMatchObject({ lastRunAt: undefined, allowances: [{ symbol: 'USDC', amount: null }] });
    expect(await run([plan('1')], null)).toEqual({ plans: [], unavailable: ['base'] });
  });
});
