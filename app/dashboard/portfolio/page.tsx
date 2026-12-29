'use client';

import dynamic from 'next/dynamic';
import { useWallet } from '@/lib/wallet-context';
import { STELLAR_TESTNET } from '@/lib/config/stellar';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { usePortfolioOverview } from '@/hooks/usePortfolioOverview';
import { PortfolioOverviewView } from '@/components/portfolio/PortfolioOverviewView';
import { WalletAssetsPanel } from '@/components/portfolio/WalletAssetsPanel';
import { IdleYieldPanel } from '@/components/yield/IdleYieldPanel';

// Brings the Stellar SDK with it, so it is loaded only for someone with a Stellar address.
const StellarPlans = dynamic(() => import('@/components/stellar/StellarPlans').then((m) => m.StellarPlans), { ssr: false });

// -----------------------------------------------------------------------------
// Portfolio: the user's baskets on every network, with interest and profit/
// loss, on one screen (GET /api/portfolio/overview), then the tokens in the
// wallet. A4: valued from holdings, never shares × NAV; cost basis and
// realized P&L come from the ledger. A number that is not known is "—".
//
// The EVM networks need a sign-in. Stellar does not: it is public chain data,
// so a Stellar wallet alone opens the page with what is on Stellar.
// -----------------------------------------------------------------------------

export default function PortfolioPage() {
  const { isConnected, isConnecting, isSigningIn, isAuthReady, authError, connect, signIn, authUser } = useWallet();
  const stellarWallet = useStellarWallet();
  const { data, error, loading, reload, stellarAddress, setStellarAddress } = usePortfolioOverview(authUser?.id ?? null, isAuthReady);

  const evmLabel = (idle: string) => (isConnecting ? 'Connecting…' : isSigningIn ? 'Confirm the signature in your wallet…' : isConnected ? 'Sign in with wallet' : idle);
  const evmButton = { type: 'button' as const, onClick: isConnected ? signIn : connect, disabled: isConnecting || isSigningIn };

  if (isAuthReady && !authUser && !stellarAddress) {
    return (
      <main className="wrap" style={{ paddingBottom: 80, paddingTop: 44 }}>
        <div className="app-intro">
          <h1 style={{ marginTop: 16 }}>Portfolio</h1>
          <p className="lead">Connect a wallet to see your bags. One is enough, and you can add the other later.</p>
        </div>
        <div className="create-card" style={{ marginTop: 32, maxWidth: 480 }}>
          <button className="btn btn-primary" {...evmButton}>
            {evmLabel('Connect wallet')}
          </button>
          {authError && <p role="alert" className="pf-note pf-down">{authError}</p>}
          <p className="pf-note">
            For Robinhood Chain, Base and Arbitrum. Signing in is free: it&apos;s a message signature, not a transaction, and never costs gas.
          </p>
          {STELLAR_TESTNET && (
            <>
              <button type="button" className="btn btn-ghost" style={{ marginTop: 20 }} onClick={() => void stellarWallet.connect()} disabled={stellarWallet.isConnecting}>
                {stellarWallet.isConnecting ? 'Waiting for your wallet…' : 'Connect Stellar wallet'}
              </button>
              {stellarWallet.error && <p role="alert" className="pf-note pf-down">{stellarWallet.error}</p>}
              <p className="pf-note">For Stellar. No sign-in needed.</p>
            </>
          )}
        </div>
      </main>
    );
  }

  const stellarOnly = isAuthReady && !authUser;
  return (
    <main className="wrap" style={{ paddingBottom: 80, paddingTop: 44 }}>
      <div className="app-intro">
        <h1 style={{ marginTop: 16 }}>Portfolio</h1>
        <p className="lead">{stellarOnly ? 'Your bags on Stellar, at live prices.' : 'Your bags on every network and the tokens in your wallet, at live prices.'}</p>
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
          notice={
            stellarOnly && (
              <p className="pf-note">
                Showing Stellar only.{' '}
                <button className="pf-link" {...evmButton}>
                  {evmLabel('Connect an EVM wallet')}
                </button>{' '}
                to add Robinhood Chain, Base and Arbitrum.
                {authError && <span role="alert" className="pf-down"> {authError}</span>}
              </p>
            )
          }
        />
      ) : (
        !error && <p style={{ color: 'var(--ink-soft)', fontSize: 13.5, marginTop: 32 }}>Reading every network…</p>
      )}

      {STELLAR_TESTNET && stellarAddress && <StellarPlans key={stellarAddress} address={stellarAddress} onChanged={reload} />}

      {authUser && (
        <>
          <WalletAssetsPanel walletAddress={authUser.walletAddress} />
          <IdleYieldPanel walletAddress={authUser.walletAddress} />
        </>
      )}
    </main>
  );
}
