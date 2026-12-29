// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const WALLET = '0x' + '1'.repeat(40);
const steps: string[] = [];
const signTypedData = vi.fn();
const send = vi.fn();
vi.mock('@/lib/wallet-context', () => ({ useWallet: () => ({ authUser: { id: 'u1', walletAddress: WALLET, displayName: null } }) }));
vi.mock('@/lib/blockchain/wallet-client', () => ({
  getBrowserWalletClientForChain: async () => ({ signTypedData }),
  ensureErc20AllowanceOnChain: async (_w: string, _c: number, token: string, spender: string, amount: string) => void steps.push(`approve ${token} ${spender} ${amount}`),
  sendComposerTransaction: (...a: unknown[]) => send(...a),
  sendAndConfirmTransaction: (...a: unknown[]) => (steps.push('revoke'), send(...a)),
  lowerErc20AllowanceOnChain: async (_w: string, _c: number, token: string, spender: string, amount: bigint) => void steps.push(`lower ${token} ${spender} ${amount}`),
}));

import { fromBigJson, toBigJson } from '@/lib/automation/json';
import { AutomationPanel } from '../AutomationPanel';

const ID = `0x${'a'.repeat(64)}`;
const available = { dca: true, rebalance: false, chainId: 84532, symbol: 'USDC' };
const terms = { perRun: '50', total: '600', symbol: 'USDC', runs: 12, periodSeconds: 604800, startsAt: 1_800_000_000, expiresAt: 1_807_000_000, dropBps: null, targetCost: null };
const plan = { kind: 'DCA', id: ID, state: 'DONE_THIS_WINDOW', detail: null, active: true, revoked: null, approvals: [], createdAt: 'x', executor: '0xe', terms, runs: 3, spent: '150', nextAt: null, history: [], missed: [] };
const prepared = {
  kind: 'DCA', id: ID, authorization: { budget: BigInt(600_000_000) }, typedData: { domain: {}, types: {}, primaryType: 'DcaAuthorization', message: {} },
  approvals: [{ token: '0xusdc', symbol: 'USDC', spender: '0xexecutor', amountRaw: BigInt(600_000_000) }],
  summary: { ...terms, assets: [{ symbol: 'NVDA', weightBps: 10_000, amount: '50', maxPrice: '240', oracle: true }] },
};

let plans: unknown[] = [];
let posts: { url: string; body: any }[] = [];
let answers: Record<string, unknown> = {};
let status = 200;
beforeEach(() => {
  plans = [];
  posts = [];
  answers = {};
  status = 200;
  steps.length = 0;
  signTypedData.mockReset().mockImplementation(async () => (steps.push('sign'), '0xsig'));
  send.mockReset().mockResolvedValue('0xhash');
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response(toBigJson({ available, plans }), { status });
    posts.push({ url, body: fromBigJson(String(init.body)) });
    const answer = answers[url.split('/automation')[1]] ?? {};
    return new Response(toBigJson(answer), { status: (answer as { error?: string }).error ? 409 : 200 });
  }) as unknown as typeof fetch;
});
afterEach(cleanup);

const review = async () => {
  answers['/prepare'] = prepared;
  render(<AutomationPanel bagId="b1" />);
  fireEvent.click(await screen.findByText('Set up'));
  fireEvent.click(screen.getByText('Review'));
  return screen.findByTestId('automation-review');
};

describe('AutomationPanel', () => {
  it('shows nothing where automation is not available', async () => {
    status = 404;
    const { container } = render(<AutomationPanel bagId="b1" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('shows the limits before anything is signed', async () => {
    const box = await review();
    expect(posts).toEqual([{ url: '/api/bags/b1/automation/prepare', body: { kind: 'DCA', limits: { amountPerRun: '50', runs: 12, period: 'WEEKLY', priceLimitPercent: 20 } } }]);
    expect(box.textContent).toMatch(/50 USDC per purchase, 12 purchases, 600 USDC in total/);
    expect(box.textContent).toMatch(/NVDA 240 USDC/);
    expect(box.textContent).toMatch(/never an unlimited amount/);
    expect(box.textContent).toMatch(/not been audited/);
    expect(steps).toEqual([]);
  });

  it('buying by price: asks for the drop and the time, and says what it waits for', async () => {
    answers['/prepare'] = { ...prepared, summary: { ...prepared.summary, dropBps: 1000, targetCost: '45' } };
    render(<AutomationPanel bagId="b1" />);
    fireEvent.click(await screen.findByText('Set up'));
    fireEvent.click(screen.getByText('By price'));
    fireEvent.click(screen.getByText('Review'));
    const box = await screen.findByTestId('automation-review');
    expect(posts[0].body.limits).toEqual({ amountPerRun: '50', runs: 12, period: 'WEEKLY', priceDropPercent: 10, days: 90 });
    expect(box.textContent).toMatch(/when what 50 USDC buys now costs 45 USDC or less \(10% cheaper/);
    expect(box.textContent).toMatch(/at least 7 day\(s\) apart/);
  });

  it('a plan by price shows how far the price is from its target', async () => {
    plans = [{ ...plan, state: 'WAITING_PRICE', detail: 'the basket costs 11.2% more than your target', terms: { ...terms, dropBps: 1000, targetCost: '45' } }];
    render(<AutomationPanel bagId="b1" />);
    expect((await screen.findByTestId('automation-state')).textContent).toBe('Waiting: the basket costs 11.2% more than your target');
    expect(screen.getByText(/costs 45 USDC or less \(10% cheaper\)/)).toBeTruthy();
  });

  it('signs first, then approves exactly the prepared amount, then starts', async () => {
    await review();
    fireEvent.click(screen.getByText('Sign and start'));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(steps).toEqual(['sign', 'approve 0xusdc 0xexecutor 600000000']);
    expect(posts[1]).toEqual({ url: '/api/bags/b1/automation', body: { kind: 'DCA', authorization: prepared.authorization, signature: '0xsig' } });
  });

  it('a refused signature approves nothing and starts nothing', async () => {
    signTypedData.mockRejectedValue(Object.assign(new Error('User rejected the request.'), { code: 4001 }));
    await review();
    fireEvent.click(screen.getByText('Sign and start'));
    await screen.findByRole('alert');
    expect(steps).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it('shows progress and skipped purchases', async () => {
    plans = [{ ...plan, missed: [{ at: 1_800_000_000, reason: 'WAITING_PRICE' }] }];
    render(<AutomationPanel bagId="b1" />);
    expect((await screen.findByTestId('automation-state')).textContent).toBe('Bought. Waiting for the next date');
    expect(screen.getByText(/3 of 12 done, 150 USDC of 600 USDC spent/)).toBeTruthy();
    expect(screen.getByText(/price outside your limit/).textContent).toMatch(/not made up/);
    expect(screen.queryByText('Set up')).toBeNull();
  });

  const leftover = { token: '0xusdc', symbol: 'USDC', spender: '0xe', left: '450', keepRaw: BigInt(0), keep: '0' };

  it('stopping stops the bot first, then ends the permission on-chain, then takes the approval back', async () => {
    plans = [plan];
    answers[`/${ID}/stop`] = { revoke: { to: '0xe', data: '0x1', value: '0', chainId: 84532 }, approvals: [leftover] };
    render(<AutomationPanel bagId="b1" />);
    fireEvent.click(await screen.findByText('Stop'));
    await waitFor(() => expect(send).toHaveBeenCalledWith(WALLET, { to: '0xe', data: '0x1', value: '0', chainId: 84532 }));
    expect(posts[0].url).toBe(`/api/bags/b1/automation/${ID}/stop`);
    await waitFor(() => expect(steps).toEqual(['revoke', 'lower 0xusdc 0xe 0']));
  });

  it('shows the signed permission and the approvals of a stopped plan as two things, each with its own button', async () => {
    plans = [{ ...plan, state: 'STOPPED', active: false, revoked: true, approvals: [{ ...leftover, keepRaw: BigInt(100_000_000), keep: '100' }] }];
    render(<AutomationPanel bagId="b1" />);
    const box = await screen.findByTestId('plan-permissions');
    expect(box.textContent).toMatch(/Ended on-chain/);
    expect(box.textContent).toMatch(/450 USDC still approved to the contract; your other plans need 100 USDC/);
    expect(screen.queryByText('End it on-chain')).toBeNull();
    fireEvent.click(screen.getByText('Take back'));
    await waitFor(() => expect(steps).toEqual(['lower 0xusdc 0xe 100000000']));
    expect(posts).toEqual([]);
  });

  it('never calls an unread approval done, and says nothing about a finished plan that left none', async () => {
    plans = [{ ...plan, state: 'STOPPED', active: false, revoked: null, approvals: null }];
    const { unmount } = render(<AutomationPanel bagId="b1" />);
    expect((await screen.findByTestId('plan-permissions')).textContent).toMatch(/Could not be checked/);
    expect(screen.queryByLabelText('Done')).toBeNull();
    unmount();
    plans = [{ ...plan, state: 'COMPLETED', active: false }];
    render(<AutomationPanel bagId="b1" />);
    await screen.findByTestId('automation-state');
    expect(screen.queryByTestId('plan-permissions')).toBeNull();
  });

  it('a stopped plan that is still valid on-chain says so and can be ended', async () => {
    plans = [{ ...plan, state: 'STOPPED', active: false, revoked: false }];
    render(<AutomationPanel bagId="b1" />);
    expect(await screen.findByText('End it on-chain')).toBeTruthy();
    expect(screen.getByText('Set up')).toBeTruthy();
  });

  it('opened for one ended plan, offers its approval back even when the Bag has a newer plan', async () => {
    const left = [{ token: '0xusdc', symbol: 'USDC', spender: '0xe', left: '450', keepRaw: BigInt(0), keep: '0' }];
    plans = [plan, { ...plan, id: '0xold', state: 'COMPLETED', active: false, approvals: left }];
    render(<AutomationPanel bagId="b1" planId="0xold" />);
    expect(await screen.findByText('Take back')).toBeTruthy();
    expect(screen.queryByText('Stop')).toBeNull();
    expect(screen.queryByText('Set up')).toBeNull();
  });

  it('running it yourself shows why it cannot run', async () => {
    plans = [plan];
    answers[`/${ID}/run`] = { error: 'No purchase is due right now.' };
    render(<AutomationPanel bagId="b1" />);
    fireEvent.click(await screen.findByText('Run it myself now'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/No purchase is due/);
    expect(send).not.toHaveBeenCalled();
  });
});
