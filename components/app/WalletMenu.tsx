'use client';

import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, Copy, LogOut, RefreshCw, User, Wallet } from 'lucide-react';
import { useWallet, shortenAddress } from '@/lib/wallet-context';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useDismiss } from '@/hooks/use-dismiss';
import { ThemeToggle } from '@/components/ui/ThemeToggle';
import { DensityControl } from '@/components/ui/DensityControl';
import { PROFILE_NAV } from './app-nav';
import { StellarWalletItem } from './StellarWalletItem';

/**
 * The profile menu: the pages that are not in the top bar, the connected account ("Switch account",
 * "Disconnect") and how the app looks. With only a Stellar wallet, the pill shows that one. Without a wallet it is a small icon with the pages and the display settings.
 * A wallet does not tell a site when the user selects an account the site is not connected to, so the
 * menu says how to switch instead of the site guessing.
 */
export function WalletMenu() {
  const { isConnected, walletAddress, chainName, connect, disconnect, switchAccount } = useWallet();
  const { signer: stellar } = useStellarWallet();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, rootRef);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(walletAddress);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: the address is still shown in full.
    }
  };

  return (
    <div className="wallet-menu" ref={rootRef}>
      {isConnected || stellar ? (
        <button type="button" className="wallet-pill" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span className="dot" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--emerald)' }} />
          {shortenAddress(isConnected ? walletAddress : stellar!.address)}
        </button>
      ) : (
        <button type="button" className="theme-toggle" aria-label="Profile menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <User size={16} />
        </button>
      )}
      {open && (
        <div className="wallet-menu-panel" role="menu">
          {PROFILE_NAV.map((link) => (
            <Link key={link.href} href={link.href} role="menuitem" className="wallet-menu-item" onClick={close}>
              <link.icon size={14} /> {link.label}
            </Link>
          ))}

          <div className="wallet-menu-row">
            <span>Display</span>
            <DensityControl />
            <ThemeToggle />
          </div>

          {isConnected && (
            <>
              <div className="wallet-menu-label">Connected account{chainName ? ` · ${chainName}` : ''}</div>
              <button type="button" className="wallet-menu-address mono" onClick={copy} title="Copy address">
                <span>{walletAddress}</span>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
              <button
                type="button"
                role="menuitem"
                className="wallet-menu-item"
                onClick={() => {
                  close();
                  void switchAccount();
                }}
              >
                <RefreshCw size={14} /> Switch account
              </button>
              <button
                type="button"
                role="menuitem"
                className="wallet-menu-item"
                onClick={() => {
                  close();
                  disconnect();
                }}
              >
                <LogOut size={14} /> Disconnect
              </button>
              <p className="wallet-menu-hint">
                Picked another account in your wallet and this site still shows the old one? Wallets only share accounts you
                connected: use Switch account, or Disconnect and connect again, and the wallet asks which account to use.
              </p>
            </>
          )}
          {!isConnected && stellar && (
            <button
              type="button"
              role="menuitem"
              className="wallet-menu-item"
              onClick={() => {
                close();
                void connect();
              }}
            >
              <Wallet size={14} /> Connect a wallet for the other networks
            </button>
          )}
          {(isConnected || stellar) && <StellarWalletItem />}
        </div>
      )}
    </div>
  );
}
