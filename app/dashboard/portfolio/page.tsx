'use client';

import { useWallet } from '@/lib/wallet-context';
import { STELLAR_TESTNET } from '@/lib/config/stellar';
import { usePortfolioOverview } from '@/hooks/usePortfolioOverview';
import { PortfolioOverviewView } from '@/components/portfolio/PortfolioOverviewView';
import { WalletAssetsPanel } from '@/components/portfolio/WalletAssetsPanel';
import { IdleYieldPanel } from '@/components/yield/IdleYieldPanel';

// -----------------------------------------------------------------------------
// Portfolio: the signed-in user's baskets on every network, with interest and
// profit/loss, on one screen (GET /api/portfolio/overview), then the tokens in
// the wallet. A4: valued from holdings, never shares × NAV; cost basis and
// realized P&L come from the ledger. A number that is not known is "—".
// -----------------------------------------------------------------------------

export default function PortfolioPage() {
  const { isConnected, isConnecting, isSigningIn, authError, connect, signIn, authUser } = useWallet();
  const { data, error, loading, reload, stellarAddress, setStellarAddress } = usePortfolioOverview(authUser?.id ?? null);

  if (!authUser) {
    return (
      <main className="wrap" style={{ paddingBottom: 80, paddingTop: 44 }}>
        <div className="app-intro">
          <h1 style={{ marginTop: 16 }}>Portfolio</h1>
          <p className="lead">Your Bag positions are tied to your wallet — connect and sign in to see them.</p>
        </div>
        <div className="create-card" style={{ marginTop: 32, maxWidth: 480 }}>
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
            Signing in is free — it&apos;s a message signature, not a transaction, and never costs gas.
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="wrap" style={{ paddingBottom: 80, paddingTop: 44 }}>
      <div className="app-intro">
        <h1 style={{ marginTop: 16 }}>Portfolio</h1>
        <p className="lead">Your bags on every network and the tokens in your wallet, at live prices.</p>
      </div>

      {error && (
        <p role="alert" className="pf-note pf-down" style={{ marginTop: 24 }}>
          Could not load your bags: {error}{' '}
          <button type="button" className="pf-link" onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {data ? (
        <PortfolioOverviewView
          data={data}
          loading={loading}
          onReload={reload}
          stellar={STELLAR_TESTNET ? { address: stellarAddress, onChange: setStellarAddress } : undefined}
        />
      ) : (
        !error && <p style={{ color: 'var(--ink-soft)', fontSize: 13.5, marginTop: 32 }}>Reading every network…</p>
      )}

      <WalletAssetsPanel walletAddress={authUser.walletAddress} />
      <IdleYieldPanel walletAddress={authUser.walletAddress} />
    </main>
  );
}
