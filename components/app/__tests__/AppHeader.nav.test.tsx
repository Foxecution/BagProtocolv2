// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

afterEach(cleanup);

let pathname = '/dashboard/explore';
const push = vi.fn();
vi.mock('next/navigation', () => ({ usePathname: () => pathname, useRouter: () => ({ push }) }));
vi.mock('next/image', () => ({ default: (props: Record<string, unknown>) => <span role="img" aria-label={String(props.alt)} /> }));
vi.mock('@/lib/wallet-context', () => ({
  useWallet: () => ({ isConnected: false, isConnecting: false, hasProvider: true, chainName: 'Robinhood Chain', error: null, connect: vi.fn() }),
}));
vi.mock('@/lib/stellar/wallet-context', () => ({ useStellarWallet: () => ({ signer: null }) }));
vi.mock('../NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('../WalletMenu', () => ({ WalletMenu: () => null }));

import { AppHeader } from '../AppHeader';
import { APP_NAV, PROFILE_NAV, isActiveLink } from '../app-nav';

describe('App top bar', () => {
  it('lists the four main pages, in the top bar and in the phone bar; a Bag page and Octopus count as Invest', () => {
    pathname = '/dashboard/bag/d855d1e6';
    render(<AppHeader />);
    for (const name of ['App', 'App, phone']) {
      const links = Array.from(screen.getByRole('navigation', { name }).querySelectorAll('a'));
      expect(links.map((a) => a.textContent)).toEqual(['Invest', 'Portfolio', 'Swap', 'Create']);
      expect(links[0]).toHaveAttribute('aria-current', 'page');
      expect(links[1]).not.toHaveAttribute('aria-current');
    }
    expect(isActiveLink(APP_NAV[0], '/dashboard/octopus')).toBe(true);
  });

  it('keeps the other pages reachable from the profile menu', () => {
    expect(PROFILE_NAV.map((l) => l.label)).toEqual(['Profile', 'Leaderboard', 'Proof']);
  });

  it('search goes to Invest with the query', () => {
    render(<AppHeader />);
    fireEvent.change(screen.getByLabelText('Search Bags'), { target: { value: 'NVDA ' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(push).toHaveBeenCalledWith('/dashboard/explore?q=NVDA');
  });

  it('matches whole path segments only', () => {
    const create = APP_NAV.find((l) => l.label === 'Create')!;
    expect(isActiveLink(create, '/dashboard/create')).toBe(true);
    expect(isActiveLink(create, '/dashboard/created')).toBe(false);
    expect(isActiveLink(create, null)).toBe(false);
  });
});
