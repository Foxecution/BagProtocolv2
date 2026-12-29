// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { PortfolioPlan } from '@/lib/automation/portfolio';

vi.mock('@/components/bags/AutomationPanel', () => ({ AutomationPanel: () => null, stateText: (p: { active: boolean }) => (p.active ? 'Running' : 'Finished') }));
const { AutomaticPlans } = await import('../AutomaticPlans');
const { planFactsOf, planStateOf } = await import('../EvmPlans');

const NOW = 1_798_000_000;
const dca = (over: object = {}) =>
  ({
    id: '0x1', kind: 'DCA', active: true, revoked: null, state: 'DUE', approvals: [], chain: 'base', bagId: 'b1', bagName: 'Blue Chips', lastRunAt: null, spent: '150', nextAt: NOW + 86_400,
    terms: { perRun: '50', total: '600', symbol: 'USDC', runs: 12, periodSeconds: 604_800, startsAt: NOW, expiresAt: NOW + 86_400 * 90, dropBps: null },
    allowances: [{ symbol: 'USDC', amount: '450' }],
    ...over,
  }) as unknown as PortfolioPlan;
const fact = (p: PortfolioPlan, label: string) => planFactsOf(p, NOW).find((f) => f.label === label)!;
const answer = (body: object, ok = true) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, status: ok ? 200 : 503, text: async () => JSON.stringify(body) })));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('automatic plans in the portfolio', () => {
  it('warns when the allowance no longer covers the plan, and never shows an unread one as zero', () => {
    expect(fact(dca(), 'Budget').value).toBe('150 of 600 USDC spent');
    expect(fact(dca(), 'Allowance left')).toMatchObject({ value: '450 USDC', warn: false });
    expect(fact(dca({ allowances: [{ symbol: 'USDC', amount: '100' }] }), 'Allowance left').warn).toContain('450 USDC still planned');
    expect(fact(dca({ allowances: [{ symbol: 'USDC', amount: null }] }), 'Allowance left').value).toBe('Could not be read');
    expect(fact(dca({ lastRunAt: undefined }), 'Last run').value).toBe('Could not be read');
  });

  it('says what an ended plan left behind', () => {
    const left = [{ symbol: 'USDC', left: '450' }];
    const ended = (over: object) => planStateOf(dca({ active: false, state: 'STOPPED', revoked: true, ...over }));
    expect(ended({ approvals: left })).toBe('Stopped. The contract is still approved for 450 USDC. Open Manage to take it back.');
    expect(ended({ state: 'COMPLETED', revoked: null, approvals: left })).toMatch(/^Finished\. The contract is still approved/);
    expect(ended({ approvals: null })).toContain('could not be read');
    expect(ended({ revoked: null })).toContain('could not be read');
  });

  it('says nothing runs only when that is known', async () => {
    const show = () => render(<AutomaticPlans signedIn stellarAddress={null} onChanged={() => {}} />);
    answer({ plans: [], unavailable: [] });
    show();
    expect(await screen.findByText(/Nothing runs by itself/)).toBeTruthy();
    cleanup();
    answer({ plans: [], unavailable: ['base'] });
    show();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText(/Nothing runs by itself/)).toBeNull();
    cleanup();
    answer({ plans: [dca({ active: false, state: 'STOPPED', revoked: false })], unavailable: [] });
    show();
    await waitFor(() => expect(screen.getByText(/still valid on chain/)).toBeTruthy());
  });
});
