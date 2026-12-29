// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { buildOverview } from '@/lib/portfolio/summary';
import type { PortfolioPosition } from '@/lib/portfolio/types';
import { PortfolioOverviewView } from '../PortfolioOverviewView';

const pos = (id: string, network: string, over: Partial<PortfolioPosition> = {}): PortfolioPosition => ({
  id, name: `Bag ${id}`, symbol: id, href: `/dashboard/bag/${id}`, networks: [network], closed: false,
  assets: [{ network, address: '0xabcdef0123456789', symbol: null, quantity: '2', price: '55', exposure: '110', value: '110', costBasis: '100', state: 'IN_SYNC' }],
  exposure: '110', value: '110', costBasis: '100', realizedPnl: '0', interest: '0', ...over,
});
const data = buildOverview(
  [{
    networks: [
      { id: 'robinhood', name: 'Robinhood Chain', status: 'OK' },
      { id: 'base', name: 'Base', status: 'OK' },
      { id: 'arbitrum', name: 'Arbitrum One', status: 'ERROR', note: 'Your baskets here could not be loaded right now.' },
      { id: 'stellar-testnet', name: 'Stellar testnet', status: 'OK' },
    ],
    positions: [pos('R', 'robinhood'), pos('B', 'base', { closed: true, assets: [], exposure: null, value: null, costBasis: null, realizedPnl: '-4' }), pos('S', 'stellar-testnet', { href: null, value: '999' })],
    yields: [{ id: 'v', network: 'base', name: 'USDC vault', assetSymbol: 'USDC', value: '20', earned: null }],
  }],
  '2026-12-29T00:00:00Z'
);
afterEach(cleanup);
const show = (stellar?: { address: string | null; onChange: (a: string | null) => void }) => render(<PortfolioOverviewView data={data} loading={false} onReload={() => {}} stellar={stellar} />);
const stat = (label: string) => screen.getByText(label, { selector: '.l' }).parentElement!;

describe('PortfolioOverviewView', () => {
  it('adds every network together, calls it test money and says what could not be read', () => {
    show();
    expect(stat('Total value').textContent).toContain('$1,129.00*');
    expect(stat('Total value').textContent).toContain('Test money');
    expect(stat('Profit / loss').textContent).toContain('+$16.00*');
    expect(screen.getByRole('alert').textContent).toContain('Arbitrum One');
    expect(screen.getByText('Bag S')).toBeTruthy();
    expect(screen.getByText('Sold', { selector: '.pf-tag' })).toBeTruthy();
    // Interest without a record is unknown, not zero.
    expect(within(screen.getByText('USDC vault').closest('tr')!).getByText('—')).toBeTruthy();
  });

  it('says when the prices were read and names the assets that have none', () => {
    const noPrice = pos('N', 'base', { value: null, exposure: null, assets: [{ ...pos('N', 'base').assets[0], symbol: 'LINK', price: null, value: null, exposure: null }] });
    const { rerender } = render(<PortfolioOverviewView data={buildOverview([{ networks: [{ id: 'base', name: 'Base', status: 'OK' }], positions: [noPrice], yields: [] }], '2026-12-29T10:00:00Z')} loading={false} onReload={() => {}} />);
    expect(screen.getByTestId('unpriced').textContent).toBe('No price right now for LINK. The totals leave it out.');
    expect(screen.getByText(/Prices from 29 Dec 2026/)).toBeTruthy();
    rerender(<PortfolioOverviewView data={data} loading={false} onReload={() => {}} />);
    expect(screen.queryByTestId('unpriced')).toBeNull();
  });

  it('choosing a network narrows the numbers and the lists to it', () => {
    show();
    fireEvent.change(screen.getByLabelText('Network'), { target: { value: 'robinhood' } });
    expect(stat('Total value').textContent).toContain('$110.00');
    expect(stat('Total value').textContent).not.toContain('*');
    expect(stat('Return on open bags').textContent).toContain('+10.00%');
    expect(screen.queryByText('Bag B')).toBeNull();
    expect(screen.queryByText('USDC vault')).toBeNull();
  });

  it('Stellar bags are in the list, and the network can be chosen like any other', () => {
    show({ address: `G${'A'.repeat(55)}`, onChange: () => {} });
    expect(screen.queryByText(/No bags found for this address/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Network'), { target: { value: 'stellar-testnet' } });
    expect(screen.getByText('Bag S')).toBeTruthy();
    expect(screen.queryByText('Bag R')).toBeNull();
  });

  it('says so when a Stellar address has no bags', () => {
    const o = buildOverview([{ networks: [{ id: 'stellar-testnet', name: 'Stellar testnet', status: 'OK' }], positions: [], yields: [] }], 'x');
    render(<PortfolioOverviewView data={o} loading={false} onReload={() => {}} stellar={{ address: `G${'A'.repeat(55)}`, onChange: () => {} }} />);
    expect(screen.getByText('No bags found for this address.')).toBeTruthy();
  });

  it('shows Aave interest only for bags that have some', () => {
    const o = buildOverview([{ networks: [{ id: 'base', name: 'Base', status: 'OK' }], positions: [pos('A', 'base', { interest: '1.5' }), pos('N', 'base')], yields: [] }], 'x');
    render(<PortfolioOverviewView data={o} loading={false} onReload={() => {}} />);
    expect(screen.getAllByText(/Aave interest/).map((e) => e.textContent)).toEqual(['Aave interest +$1.50']);
    expect(stat('Profit / loss').textContent).toContain('Interest +$1.50');
  });

  it('a bag opens to its assets', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Assets in Bag R' }));
    expect(screen.getByText('2 × $55')).toBeTruthy();
  });

  it('takes a Stellar address only in the right shape, and can forget it', () => {
    const onChange = vi.fn();
    show({ address: null, onChange });
    const input = screen.getByLabelText(/Stellar address/);
    fireEvent.change(input, { target: { value: '0x123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText(/starts with G/)).toBeTruthy();
    fireEvent.change(input, { target: { value: ` G${'A'.repeat(55)} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onChange).toHaveBeenCalledWith(`G${'A'.repeat(55)}`);
    cleanup();
    show({ address: `G${'A'.repeat(55)}`, onChange });
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});
