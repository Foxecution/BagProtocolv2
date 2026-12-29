'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Wallet, Loader2, Search } from 'lucide-react';
import { useWallet } from '@/lib/wallet-context';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { networkName } from '@/lib/config/networks';
import { octopusNetwork } from '@/components/octopus/networks';
import { useAppNetwork } from '@/lib/network-store';
import { NotificationBell } from './NotificationBell';
import { WalletMenu } from './WalletMenu';
import { APP_NAV, isActiveLink } from './app-nav';
import { ThemeToggle } from '@/components/ui/ThemeToggle';
import { DensityControl } from '@/components/ui/DensityControl';

// Top bar: brand, the app's pages (app-nav.ts), search, chain, theme, alerts and wallet.
// Below 1101px the page links move into the menu button's panel.
const APP_LINKS = APP_NAV;

const PANEL_ID = 'app-mobile-nav';

export function AppHeader() {
  const { isConnected, isConnecting, hasProvider, chainName, error, connect } = useWallet();
  const { signer: stellar } = useStellarWallet();
  const [network] = useAppNetwork();
  const [menuOpen, setMenuOpen] = useState(false);
  const [search, setSearch] = useState('');
  const toggleRef = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  const pathname = usePathname();

  // The badge names the network on screen: Stellar's pages, otherwise the EVM wallet's network.
  const onStellar =
    pathname?.startsWith('/dashboard/bag/stellar-') ||
    (pathname === '/dashboard/octopus' && octopusNetwork(network).id === 'stellar') ||
    (network === 'stellar' && (pathname === '/dashboard/swap' || pathname === '/dashboard/create'));
  const badge = onStellar || (!isConnected && stellar) ? networkName('stellar') : (chainName ?? networkName('robinhood'));

  // Search runs on Explore, which filters by name, creator or asset.
  const onSearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const q = search.trim();
    router.push(q ? `/dashboard/explore?q=${encodeURIComponent(q)}` : '/dashboard/explore');
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        toggleRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  return (
    <header>
      <div className="nav app-topbar">
        <Link href="/dashboard" className="brand app-header-brand">
          <Image src="/logo.png" alt="Bag Protocol mark" width={32} height={32} />
          <div className="brand-text">
            <span className="b1">BAG PROTOCOL</span>
            <span className="b2 mono">Studio</span>
          </div>
        </Link>

        <nav className="app-toplinks" aria-label="App">
          {APP_LINKS.map((link) => (
            <Link key={link.href} href={link.href} className="app-toplink" aria-current={isActiveLink(link, pathname) ? 'page' : undefined}>
              {link.label}
            </Link>
          ))}
        </nav>

        <form className="app-search" role="search" onSubmit={onSearch}>
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search strategies, creators, assets…"
            aria-label="Search Bags"
          />
        </form>

        <div className="app-nav-actions">
          <span className="chain-badge">
            <span className="dot" />
            {badge}
          </span>

          <DensityControl />
          <ThemeToggle />
          <NotificationBell />

          {!isConnected && stellar ? (
            // Only a Stellar wallet is connected: the pill opens the picker, which can add the other one or disconnect.
            <button type="button" className="wallet-pill" aria-label="Wallets" onClick={connect}>
              <span className="dot" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--emerald)' }} />
              {stellar.address.slice(0, 4)}…{stellar.address.slice(-4)}
            </button>
          ) : !isConnected ? (
            <button onClick={connect} disabled={isConnecting} className="btn btn-primary">
              {isConnecting ? <Loader2 size={14} className="animate-spin" /> : <Wallet size={14} />}
              {isConnecting ? 'Connecting…' : hasProvider ? 'Connect Wallet' : 'Install Wallet'}
            </button>
          ) : (
            <WalletMenu />
          )}

          {error && (
            <div className="wallet-error-toast">
              {error}
              {!hasProvider && (
                <a href="https://metamask.io/download" target="_blank" rel="noreferrer">
                  {' '}
                  Get MetaMask →
                </a>
              )}
            </div>
          )}

          <button
            ref={toggleRef}
            type="button"
            className="nav-toggle app-nav-toggle"
            aria-label="Navigation menu"
            aria-expanded={menuOpen}
            aria-controls={PANEL_ID}
            onClick={() => setMenuOpen((o) => !o)}
          >
            <span className="nav-toggle-bars" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div id={PANEL_ID} className="app-mobile-nav" hidden={!menuOpen}>
        <nav aria-label="App mobile">
          <ul>
            {APP_LINKS.map((link) => (
              <li key={link.href}>
                <Link href={link.href} aria-current={isActiveLink(link, pathname) ? 'page' : undefined} onClick={() => setMenuOpen(false)}>
                  {link.label}
                </Link>
              </li>
            ))}
            <li className="app-mobile-chain">
              <span className="chain-badge">
                <span className="dot" />
                {badge}
              </span>
            </li>
          </ul>
        </nav>
      </div>
    </header>
  );
}
