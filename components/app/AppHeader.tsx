'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Wallet, Loader2, Search } from 'lucide-react';
import { useWallet } from '@/lib/wallet-context';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { NotificationBell } from './NotificationBell';
import { WalletMenu } from './WalletMenu';
import { APP_NAV, isActiveLink } from './app-nav';

// Top bar: brand, the four main pages (app-nav.ts), search, alerts and the profile menu, which holds
// everything else. On phones the four pages are a bar at the bottom of the screen.
export function AppHeader() {
  const { isConnected, isConnecting, hasProvider, error, connect } = useWallet();
  const { signer: stellar } = useStellarWallet();
  const [search, setSearch] = useState('');
  const router = useRouter();
  const pathname = usePathname();

  // Search runs on the Invest page, which filters by name, creator or asset and has its own search box.
  const onSearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const q = search.trim();
    router.push(q ? `/dashboard/explore?q=${encodeURIComponent(q)}` : '/dashboard/explore');
  };

  return (
    <>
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
            {APP_NAV.map((link) => (
              <Link key={link.href} href={link.href} className="app-toplink" aria-current={isActiveLink(link, pathname) ? 'page' : undefined}>
                {link.label}
              </Link>
            ))}
          </nav>

          {pathname !== '/dashboard/explore' && (
            <form className="app-search" role="search" onSubmit={onSearch}>
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search bags, creators, assets…"
                aria-label="Search Bags"
              />
            </form>
          )}

          <div className="app-nav-actions">
            <NotificationBell />

            {!isConnected && !stellar && (
              <button onClick={connect} disabled={isConnecting} className="btn btn-primary">
                {isConnecting ? <Loader2 size={14} className="animate-spin" /> : <Wallet size={14} />}
                {isConnecting ? 'Connecting…' : hasProvider ? 'Connect Wallet' : 'Install Wallet'}
              </button>
            )}
            <WalletMenu />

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
          </div>
        </div>
      </header>

      {/* Outside <header>: its backdrop filter would pin a fixed child to the header instead of the screen. */}
      <nav className="app-bottomnav" aria-label="App, phone">
        {APP_NAV.map((link) => (
          <Link key={link.href} href={link.href} aria-current={isActiveLink(link, pathname) ? 'page' : undefined}>
            <link.icon size={20} aria-hidden="true" />
            {link.label}
          </Link>
        ))}
      </nav>
    </>
  );
}
