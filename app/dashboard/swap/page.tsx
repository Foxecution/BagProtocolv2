'use client';

import { useWallet } from '@/lib/wallet-context';
import dynamic from 'next/dynamic';
import { SwapCard } from '@/components/swap/SwapCard';
import { NetworkTabs } from '@/components/ui/NetworkTabs';
import { APP_NETWORKS_LIST } from '@/lib/config/networks';
import { useAppNetwork } from '@/lib/network-store';

const StellarSwap = dynamic(() => import('@/components/stellar/StellarSwap').then((m) => m.StellarSwap), { ssr: false });

// -----------------------------------------------------------------------------
// Swap — laid out like Create (components/swap/SwapCard.tsx) on the EVM
// networks and components/stellar/StellarSwap.tsx on Stellar: Multi-buy (one payment → several tokens; ETH needs no
// approval, one signature) or Multi-sell (several wallet tokens → the
// stablecoin or ETH), each in ONE transaction. Tokens stay in the user's own
// wallet; the server compiles, the wallet signs.
// -----------------------------------------------------------------------------

export default function SwapPage() {
  const { isConnected, isConnecting, isSigningIn, authError, connect, signIn, authUser } = useWallet();
  const [network, setNetwork] = useAppNetwork();

  return (
    <main className="create3" style={{ paddingBottom: 80 }}>
      <div className="create3-head">
        <span className="create3-eyebrow">Swap</span>
        <h1>Pick tokens. Swap them in one transaction.</h1>
        <p className="create3-note">
          Buy several tokens with one payment, or sell several for one — from your own wallet.
        </p>
      </div>
      <NetworkTabs networks={APP_NETWORKS_LIST} value={network} onChange={setNetwork} />

      {network === 'stellar' ? (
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
