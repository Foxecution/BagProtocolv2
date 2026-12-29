'use client';

import Link from 'next/link';
import { Star } from 'lucide-react';
import type { Bag } from '@/types';
import { allocationColor } from '@/lib/allocation-colors';
import { getDiversificationScore } from '@/lib/categorize';
import { networkName } from '@/lib/config/networks';
import { assessRisk } from '@/lib/domain/discovery/bag-discovery';
import { useWatchlist } from '@/lib/watchlist-store';

/** A Bag on Stellar in Explore. The registry records no value or returns, so the card shows how often it was bought instead. */
export function StellarBagCard({ bag }: { bag: Bag }) {
  const { isWatching, toggleWatch } = useWatchlist();
  const watching = isWatching(bag.id);
  const risk = assessRisk(bag.composition);
  const byWeight = [...bag.composition].sort((a, b) => b.weight - a.weight);
  const href = `/dashboard/bag/${bag.id}`;

  return (
    <article className="bag-card bag-card-v2">
      <div className="bcv-head">
        <span className="bcv-icon" style={{ background: allocationColor(0) }} aria-hidden="true">
          {bag.name.slice(0, 2).toUpperCase()}
        </span>
        <div className="bcv-id">
          <div className="bcv-title">
            <Link href={href} className="bcv-name">{bag.name}</Link>
          </div>
          <div className="bcv-by mono">by {bag.creator.name}</div>
        </div>
        <button
          type="button"
          className={`watch-btn ${watching ? 'on' : ''}`}
          aria-pressed={watching}
          aria-label={watching ? `Remove ${bag.name} from watchlist` : `Add ${bag.name} to watchlist`}
          onClick={() => toggleWatch(bag.id)}
        >
          <Star size={15} fill={watching ? 'currentColor' : 'none'} />
        </button>
      </div>
      <div className="bcv-chips">
        {byWeight.map((p, i) => (
          <span key={p.symbol} className="bcv-chip mono">
            <span className="bcv-dot" style={{ background: allocationColor(i) }} />
            {p.symbol} {p.weight}%
          </span>
        ))}
      </div>
      <div className="bcv-meta">
        <span className="bcv-chain">{networkName('stellar')}</span>
      </div>
      <div className="bcv-mini">
        <div>
          <span className="l">Risk</span>
          <span className={risk ? `bag-risk-chip risk-${risk.level.toLowerCase()}` : 'v'} title={risk?.reasons.join(' · ')}>
            {risk ? `${risk.level} risk` : '—'}
          </span>
        </div>
        <div>
          <span className="l">Bought</span>
          <span className="v">{bag.buys === 1 ? 'Once' : `${bag.buys ?? 0} times`}</span>
        </div>
        <div>
          <span className="l" title="Diversification score">Spread</span>
          <span className="v">{getDiversificationScore(bag.composition)}/100</span>
        </div>
      </div>
      <div className="bag-actions">
        <Link href={href} className="btn btn-primary">Invest</Link>
        <Link href={`/dashboard/create?fork=${bag.id}`} className="btn btn-ghost">Fork</Link>
      </div>
    </article>
  );
}
