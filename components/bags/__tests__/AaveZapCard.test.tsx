// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const sweep = vi.fn();
vi.mock('@/lib/blockchain/wallet-sweep-client', () => ({ executeWalletSweep: (...a: unknown[]) => sweep(...a) }));
vi.mock('@/lib/wallet-context', () => ({ useWallet: () => ({ authUser: { walletAddress: '0xabc' } }) }));
import { AaveZapCard } from '../AaveZapCard';

const asset = (over: object) => ({ address: '0x1', symbol: 'WETH', decimals: 18, status: 'OPEN', apyPercent: 1.34, worthwhile: true, depositableRaw: '1000000000000000000', depositedRaw: '0', earnedRaw: '0', withdrawableRaw: '0', depositedUsd: '0', earnedUsd: '0', ...over });
const HASH = `0x${'a'.repeat(64)}`;
let assets: object[];
let confirmStatus: number;
const posts: { url: string; body: unknown }[] = [];
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  posts.length = 0;
  confirmStatus = 200;
  localStorage.clear();
  sweep.mockReset().mockImplementation(async (_w, _p, _s, o) => (o.onSubmitted(HASH), HASH));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
    if (init?.body) posts.push({ url, body: JSON.parse(init.body!) });
    if (url.endsWith('/confirm')) return json(confirmStatus, { status: 'X' });
    if (url.includes('/positions')) return json(200, { positions: [{ bagId: 'b1', strategyExposure: '1050', costBasis: '1000', realizedPnl: null }] });
    if (init?.body) return json(200, { transaction: {}, approvals: [], legs: [{ symbol: 'WETH' }] });
    return json(200, { assets });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AaveZapCard', () => {
  it('deposits what is worth depositing in one go, and says what stays in the wallet', async () => {
    assets = [asset({}), asset({ address: '0x2', symbol: 'cbBTC', apyPercent: 0.008, worthwhile: false }), asset({ address: '0x3', symbol: 'BRETT', status: 'NO_MARKET', apyPercent: null, worthwhile: false, depositableRaw: '0' })];
    render(<AaveZapCard bagId="b1" chain="base" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Deposit WETH' }));
    await screen.findByText(/Deposited to Aave: WETH/);
    expect(posts[0].body).toEqual({ action: 'DEPOSIT', assets: ['0x1'] });
    expect(posts[1]).toMatchObject({ url: '/api/bags/b1/aave/confirm', body: { txHash: HASH } });
    expect(screen.getByText(/No Aave pool, stays in your wallet/)).toBeTruthy();
    expect(localStorage.length).toBe(0);
  });
  it('shows profit and loss with the yield included, and its ratio', async () => {
    assets = [asset({ depositableRaw: '0', depositedRaw: '5', withdrawableRaw: '5', depositedUsd: '1060', earnedUsd: '10', earnedRaw: '1' })];
    render(<AaveZapCard bagId="b1" chain="base" />);
    expect((await screen.findByTestId('aave-pnl')).textContent).toContain('+$60.00 (+6.00%)');
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw all' }));
    await screen.findByText(/Back in your wallet/);
  });
  it('an unknown yield makes the total unknown', async () => {
    assets = [asset({ depositedRaw: '5', withdrawableRaw: '5', depositedUsd: '10', earnedRaw: null, earnedUsd: null })];
    render(<AaveZapCard bagId="b1" chain="base" />);
    expect((await screen.findByTestId('aave-pnl')).textContent).toContain('Total P&L—');
  });
  it('records a deposit left unconfirmed by an earlier visit', async () => {
    assets = [asset({})];
    localStorage.setItem('bag:aave-pending:0xabc:b1', JSON.stringify([HASH]));
    render(<AaveZapCard bagId="b1" chain="base" />);
    await waitFor(() => expect(posts).toEqual([{ url: '/api/bags/b1/aave/confirm', body: { txHash: HASH } }]));
    await waitFor(() => expect(localStorage.length).toBe(0));
  });
  it('is absent where Aave has no market', () => {
    const { container } = render(<AaveZapCard bagId="b1" chain="robinhood" />);
    expect(container.innerHTML).toBe('');
    expect(fetch).not.toHaveBeenCalled();
  });
});
