// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { buildOverview } from '@/lib/portfolio/summary';
import { STELLAR_ADDRESS_EVENT, STELLAR_ADDRESS_KEY } from '@/lib/config/stellar';

const w = vi.hoisted(() => ({
  evm: { isConnected: false, isConnecting: false, isSigningIn: false, isAuthReady: true, authError: null, connect: vi.fn(), signIn: vi.fn(), authUser: null as null | { id: string; walletAddress: string } },
  stellar: { signer: null, isConnecting: false, error: null, connect: vi.fn(async () => null), disconnect: vi.fn() },
}));
vi.mock('@/lib/wallet-context', () => ({ useWallet: () => w.evm }));
vi.mock('@/lib/stellar/wallet-context', () => ({ useStellarWallet: () => w.stellar }));
vi.mock('@/components/portfolio/WalletAssetsPanel', () => ({ WalletAssetsPanel: () => <div>wallet tokens</div> }));
vi.mock('@/components/yield/IdleYieldPanel', () => ({ IdleYieldPanel: () => null }));

const { default: PortfolioPage } = await import('../page');
const A = `G${'A'.repeat(55)}`;
const B = `G${'B'.repeat(55)}`;
const fetchMock = vi.fn(async (_url: string) => ({
  ok: true,
  status: 200,
  json: async () => buildOverview([{ networks: [{ id: 'stellar-testnet', name: 'Stellar testnet', status: 'OK' }], positions: [], yields: [] }], 'x'),
}));
const urls = () => fetchMock.mock.calls.map((c) => c[0]).filter((u) => u.includes('/overview'));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  localStorage.clear();
  Object.assign(w.evm, { isAuthReady: true, isConnected: false, authUser: null });
});
afterEach(cleanup);

describe('Portfolio page', () => {
  it('without any wallet offers both and requests nothing', async () => {
    render(<PortfolioPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Stellar wallet' }));
    expect(w.stellar.connect).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Connect wallet' }));
    expect(w.evm.connect).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens with a Stellar address alone, says what is missing, and hides the EVM wallet panels', async () => {
    localStorage.setItem(STELLAR_ADDRESS_KEY, A);
    render(<PortfolioPage />);
    expect(await screen.findByText(/Showing Stellar only/)).toBeTruthy();
    expect(urls()).toEqual([`/api/portfolio/overview?stellar=${A}&only=stellar`]);
    expect(screen.queryByText('wallet tokens')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect an EVM wallet' }));
    expect(w.evm.connect).toHaveBeenCalled();
  });

  it('follows the Stellar wallet: connected, changed, disconnected', async () => {
    render(<PortfolioPage />);
    const set = (v: string | null) =>
      act(async () => {
        if (v) localStorage.setItem(STELLAR_ADDRESS_KEY, v);
        else localStorage.removeItem(STELLAR_ADDRESS_KEY);
        window.dispatchEvent(new Event(STELLAR_ADDRESS_EVENT));
      });
    await set(A);
    expect(await screen.findByText(/Showing Stellar only/)).toBeTruthy();
    await set(B);
    expect(urls().at(-1)).toContain(B);
    await set(null);
    expect(screen.getByRole('button', { name: 'Connect Stellar wallet' })).toBeTruthy();
    expect(screen.queryByText(/Showing Stellar only/)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits for the session check, then reads every network for a signed-in user', async () => {
    localStorage.setItem(STELLAR_ADDRESS_KEY, A);
    w.evm.isAuthReady = false;
    const { rerender } = render(<PortfolioPage />);
    expect(fetchMock).not.toHaveBeenCalled();
    Object.assign(w.evm, { isAuthReady: true, authUser: { id: 'u', walletAddress: '0x1' } });
    rerender(<PortfolioPage />);
    expect(await screen.findByText('wallet tokens')).toBeTruthy();
    expect(urls()).toEqual([`/api/portfolio/overview?stellar=${A}`]);
    expect(screen.queryByText(/Showing Stellar only/)).toBeNull();
  });
});
