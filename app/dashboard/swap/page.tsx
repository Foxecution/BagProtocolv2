'use client';

import { useWallet } from '@/lib/wallet-context';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import { SwapCard } from '@/components/swap/SwapCard';
import { NetworkTabs } from '@/components/ui/NetworkTabs';
import { APP_NETWORKS_LIST } from '@/lib/config/networks';
import { loadTransfer } from '@/lib/bridge-router/saved';
import { loadSavedFlow } from '@/lib/steps/saved';
import { useAppNetwork } from '@/lib/network-store';

const MoveMoney = dynamic(() => import('@/components/swap/MoveMoney').then((m) => m.MoveMoney), { ssr: false, loading: () => <p className="swap-empty">Loading…</p> });
const ComposeSteps = dynamic(() => import('@/components/swap/ComposeSteps').then((m) => m.ComposeSteps), { ssr: false, loading: () => <p className="swap-empty">Loading…</p> });
const StellarSwap = dynamic(() => import('@/components/stellar/StellarSwap').then((m) => m.StellarSwap), { ssr: false });

// -----------------------------------------------------------------------------
// Swap: exchange tokens on one network (components/swap/SwapCard.tsx on the EVM networks,
// components/stellar/StellarSwap.tsx on Stellar), move money between networks (components/swap/MoveMoney.tsx),
// or do several things with one amount (components/swap/ComposeSteps.tsx).
// Tokens stay in the user's own wallet; the wallet signs every step.
// -----------------------------------------------------------------------------

export default function SwapPage() {
  const { isConnected, isConnecting, isSigningIn, authError, connect, signIn, authUser } = useWallet();
  const [network, setNetwork] = useAppNetwork();
  const [task, setTask] = useState<'swap' | 'move' | 'steps'>('swap');
  // Money that is still on its way comes first.
  useEffect(() => {
    if (loadTransfer()) setTask('move');
    else if (loadSavedFlow()) setTask('steps');
  }, []);

  return (
    <main className="create3" style={{ paddingBottom: 80 }}>
      <div className="swap-head">
        <h1>Swap</h1>
        {task === 'swap' && <p className="create3-note">Buy several tokens with one payment, or sell several for one, from your own wallet.</p>}
        <div className="invest-tabs" role="group" aria-label="What to do">
          <button type="button" aria-pressed={task === 'swap'} onClick={() => setTask('swap')}>
            Swap tokens
            <small>On one network</small>
          </button>
          <button type="button" aria-pressed={task === 'move'} onClick={() => setTask('move')}>
            Move money
            <small>Between networks</small>
          </button>
          <button type="button" aria-pressed={task === 'steps'} onClick={() => setTask('steps')}>
            Combine steps
            <small>One amount, several actions</small>
          </button>
        </div>
        {task === 'swap' && <NetworkTabs networks={APP_NETWORKS_LIST} value={network} onChange={setNetwork} />}
      </div>

      {task === 'move' ? (
        <MoveMoney />
      ) : task === 'steps' ? (
        <ComposeSteps />
      ) : network === 'stellar' ? (
        <StellarSwap />
      ) : authUser ? (
        <SwapCard key={network} walletAddress={authUser.walletAddress} network={network} />
      ) : (
        <div className="create-card" style={{ margin: '32px auto 0', maxWidth: 480 }}>
          <button className="btn btn-primary" onClick={isConnected ? signIn : connect} disabled={isConnecting || isSigningIn}>
            {isConnecting
              ? 'Connecting…'
              : isSigningIn
                ? 'Confirm the signature in your wallet…'
                : isConnected
                  ? 'Sign in with wallet'
                  : 'Connect wallet'}
          </button>
          {authError && <p style={{ color: '#E0847A', fontSize: 13, marginTop: 12 }}>{authError}</p>}
          <p style={{ color: 'var(--ink-soft)', fontSize: 12.5, marginTop: 12 }}>
            Works best with MetaMask. Signing in is free — it&apos;s a message signature, not a transaction, and never costs gas.
          </p>
        </div>
      )}
    </main>
  );
}
