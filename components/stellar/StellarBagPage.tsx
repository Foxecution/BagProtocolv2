'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, GitFork } from 'lucide-react';
import { RiskSummary } from '@/components/bags/RiskSummary';
import { allocationColor, allocationGradient } from '@/lib/allocation-colors';
import { networkName } from '@/lib/config/networks';
import { STELLAR, STELLAR_CASH, STELLAR_EXPLORER, stellarSymbol } from '@/lib/config/stellar';
import { toBag } from '@/lib/stellar/bag-view';
import { showUnits } from '@/lib/stellar/client';
import { useStellarBalances } from '@/lib/stellar/use-balances';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { AutopilotPanel } from './AutopilotPanel';
import { BuyPanel } from './BuyPanel';
import { SellPanel } from './SellPanel';
import { useStellarBag } from './use-bag';

/** A Bag on Stellar: what it holds, and buying or selling it from the user's own wallet. */
export function StellarBagPage({ id }: { id: number }) {
  const { bag, missing, error, refresh } = useStellarBag(id);
  const { signer } = useStellarWallet();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const tokens = useMemo(() => [...new Set([STELLAR_CASH.address, ...(bag?.assets.map((a) => a.token) ?? [])])], [bag]);
  const { balances, refresh: refreshBalances } = useStellarBalances(signer?.address, tokens);

  if (!bag) {
    return (
      <main className="wrap" style={{ paddingTop: 80, paddingBottom: 80, textAlign: 'center' }}>
        {missing || error ? (
          <>
            <AlertTriangle size={36} style={{ margin: '0 auto 12px', color: 'var(--mute)' }} />
            <h1 style={{ fontSize: 22 }}>{missing ? 'Bag not found' : 'Couldn’t load this bag'}</h1>
            {error && <p className="pf-note">{error}</p>}
            <p className="pf-note">
              {error && (
                <button type="button" className="pf-link" onClick={() => void refresh()}>
                  Retry
                </button>
              )}{' '}
              <Link href="/dashboard/explore" className="pf-link">All bags</Link>
            </p>
          </>
        ) : (
          <p className="pf-note">Loading bag…</p>
        )}
      </main>
    );
  }

  const { composition } = toBag(bag);
  const onTraded = async () => {
    await Promise.all([refresh(), refreshBalances()]);
  };

  return (
    <main className="wrap" style={{ paddingTop: 32, paddingBottom: 80 }}>
      <Link href="/dashboard/explore" className="create-back">← All bags</Link>
      <div className="bcv-head" style={{ marginTop: 20, flexWrap: 'wrap' }}>
        <div className="bag-hero-icon" aria-hidden="true">{bag.name.slice(0, 1).toUpperCase()}</div>
        <div className="bcv-id">
          <h1 style={{ fontSize: 32, overflowWrap: 'anywhere' }}>{bag.name}</h1>
          <p className="bcv-by">
            by{' '}
            <a href={`${STELLAR_EXPLORER}/account/${bag.creator}`} target="_blank" rel="noreferrer" className="pf-link mono">
              {bag.creator.slice(0, 4)}…{bag.creator.slice(-4)}
            </a>{' '}
            · {new Date(bag.createdAt * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' })} · {bag.buys === 1 ? 'bought once' : `bought ${bag.buys} times`}
          </p>
          <div style={{ marginTop: 10 }}>
            <span className="bag-tag">{networkName('stellar')}</span>
          </div>
          <RiskSummary composition={composition} />
        </div>
        <Link href={`/dashboard/create?fork=stellar-${id}`} className="btn btn-ghost">
          <GitFork size={15} /> Fork
        </Link>
      </div>

      <div className="create3-grid">
        <section className="create3-card" aria-label="Allocation">
          <div className="create3-card-head">
            <h2>Allocation</h2>
          </div>
          <div className="create3-donut-row">
            <div className="bag-donut" style={{ background: allocationGradient(composition), width: 120, height: 120 }} aria-hidden="true">
              <div className="bag-donut-hole" style={{ width: 76, height: 76 }}>
                <span style={{ fontSize: 22, fontWeight: 700, color: 'var(--ink)' }}>{composition.length}</span>
                <span style={{ fontSize: 11, color: 'var(--mute)' }}>assets</span>
              </div>
            </div>
            <ul className="create3-legend" aria-label="Target weights">
              {composition.map((p, i) => (
                <li key={p.address}>
                  <span className="bag-swatch" style={{ background: allocationColor(i) }} aria-hidden="true" />
                  <span className="sym">{p.symbol}</span>
                  <span>{p.weight}%</span>
                </li>
              ))}
            </ul>
          </div>
          {signer && (
            <div className="create3-section">
              <span className="lbl">In your wallet</span>
              <dl className="swap3-kv">
                {tokens.map((t) => {
                  const held = balances.get(t);
                  return (
                    <div key={t}>
                      <dt>{stellarSymbol(t)}</dt>
                      <dd>{held === undefined ? '…' : held === null ? '—' : showUnits(held)}</dd>
                    </div>
                  );
                })}
              </dl>
            </div>
          )}
          <p className="create3-note">
            Weights are fixed: nobody can change this bag. Test tokens have no value and do not track real prices. Contracts are unaudited:{' '}
            <a className="pf-link" href={`${STELLAR_EXPLORER}/contract/${STELLAR.registry}`} target="_blank" rel="noreferrer">registry</a>,{' '}
            <a className="pf-link" href={`${STELLAR_EXPLORER}/contract/${STELLAR.composer}`} target="_blank" rel="noreferrer">composer</a>.
          </p>
        </section>

        <section className="create3-card create3-card-hot" aria-label="Trade">
          <div className="swap-modes" role="tablist" aria-label="Buy or sell">
            {(['buy', 'sell'] as const).map((s) => (
              <button key={s} role="tab" aria-selected={side === s} className={side === s ? 'swap-mode-tab active' : 'swap-mode-tab'} onClick={() => setSide(s)}>
                {s === 'buy' ? 'Buy' : 'Sell'}
              </button>
            ))}
          </div>
          {/* Both stay mounted: switching sides must not lose a payment that is under way. */}
          <div hidden={side !== 'buy'}>
            <BuyPanel bag={bag} balances={balances} onTraded={onTraded} />
          </div>
          <div hidden={side !== 'sell'}>
            <SellPanel bag={bag} balances={balances} onTraded={onTraded} />
          </div>
        </section>
      </div>

      <AutopilotPanel bag={bag} balances={balances} onTraded={onTraded} />
    </main>
  );
}
