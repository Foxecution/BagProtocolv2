import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutomationChain } from '../chain';
import type { AutomationStore, Plan } from '../store';

vi.mock('../service', () => ({ planView: async (d: { chain: { revoked: boolean | null } }, p: Plan) => ({ id: p.id, kind: p.kind, active: p.active, state: p.state, executor: p.executor, approvals: (p as unknown as { left?: unknown }).left ?? [], revoked: p.state !== 'STOPPED' ? null : d.chain.revoked }) }));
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

  it('keeps an ended plan while a token approval is left over from it, once per approval', async () => {
    const left = [{ token: '0xs', spender: '0xe', symbol: 'USDC', left: '450' }];
    const ended = (id: string, over: object = {}) => ({ ...plan(id, { active: false, state: 'COMPLETED' }), left, ...over }) as unknown as Plan;
    const ids = async (plans: Plan[], c = chain(true)) => (await run(plans, c)).plans.map((p) => p.id);
    expect(await ids([ended('new'), ended('old'), ended('stopped', { state: 'STOPPED' })])).toEqual(['new']);
    expect(await ids([ended('new'), ended('stopped', { state: 'STOPPED' })], chain(false))).toEqual(['new', 'stopped']);
    expect(await ids([ended('new'), ended('other', { left: [{ ...left[0], token: '0xt' }] })])).toEqual(['new', 'other']);
  });

  it('says a number could not be read instead of showing zero, and names a network that is out', async () => {
    const broken = await run([plan('1')], chain(null, () => { throw new Error('rpc'); }));
    expect(broken.plans[0]).toMatchObject({ lastRunAt: undefined, allowances: [{ symbol: 'USDC', amount: null }] });
    expect(await run([plan('1')], null)).toEqual({ plans: [], unavailable: ['base'] });
  });
});
