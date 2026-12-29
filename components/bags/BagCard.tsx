'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Bag } from '@/types';
import { bagReturns, pricedOn, returnsBasis, formatCompact, formatReturn, formatUsdCompact } from '@/lib/format';
import dynamic from 'next/dynamic';
import { getCategoryBreakdown, CATEGORY_COLORS } from '@/lib/categorize';
import { Star } from 'lucide-react';
import { StellarBagCard } from '@/components/bags/StellarBagCard';
import { VerificationBadge } from '@/components/bags/VerificationBadge';
import { assessRisk } from '@/lib/domain/discovery/bag-discovery';
import { useWatchlist } from '@/lib/watchlist-store';
import { allocationColor } from '@/lib/allocation-colors';

// Loaded when Invest is opened: the purchase flow (viem) stays out of every page that lists Bags.
const PurchasePreviewModal = dynamic(() => import('@/components/app/PurchasePreviewModal').then((m) => m.PurchasePreviewModal), { ssr: false });

interface BagCardProps {
  bag: Bag;
  isNew?: boolean;
}

function initials(name: string) {
  return name
    .split(' ')
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

export function BagCard(props: BagCardProps) {
  return props.bag.chains.includes('stellar') ? <StellarBagCard bag={props.bag} /> : <EvmBagCard {...props} />;
}

function EvmBagCard({ bag, isNew }: BagCardProps) {
  const returns = bagReturns(bag);
  // The longest return on record: 30 days, or 7 for a younger Bag.
  const [period, change] = returns.d30 !== null ? (['30 days', returns.d30] as const) : (['7 days', returns.d7] as const);

  const breakdown = getCategoryBreakdown(bag.composition);
  const dominantCategory = breakdown[0]?.category ?? 'Crypto';
  const accent = CATEGORY_COLORS[dominantCategory];
  const risk = assessRisk(bag.composition);
  const { isWatching, toggleWatch } = useWatchlist();
  const watching = isWatching(bag.id);

  const router = useRouter();
  const holders = bag.holders ?? bag.followers;

  const [showInvest, setShowInvest] = useState(false);

  const handleCreatorClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    router.push(`/dashboard/creator/${encodeURIComponent(bag.creator.address)}`);
  };

  // Up to three assets by weight; the rest as one "Others" chip.
  const byWeight = [...bag.composition].sort((x, y) => y.weight - x.weight);
  const topAssets = byWeight.slice(0, 3);
  const othersWeight = byWeight.slice(3).reduce((sum, p) => sum + p.weight, 0);

  return (
    <>
    <Link href={`/dashboard/bag/${bag.id}`} className={`bag-card bag-card-v2 ${isNew ? 'bag-card-new' : ''}`} style={{ ['--accent' as string]: accent }}>
      <div className="bcv-head">
        <span className="bcv-icon" style={{ background: allocationColor(0) }} aria-hidden="true">
          {initials(bag.name)}
        </span>
        <div className="bcv-id">
          <div className="bcv-title">
            <span className="bcv-name">{bag.name}</span>
            {isNew && <span className="bag-new-badge">Just Published</span>}
          </div>
          <div className="bcv-by">
            by{' '}
            <span className="creator-link" onClick={handleCreatorClick}>
              {bag.creator.name}
            </span>
            {bag.creator.verified && <span className="bcv-tick" title="Verified creator"> ✓</span>}
          </div>
        </div>
        <button
          type="button"
          className={`watch-btn ${watching ? 'on' : ''}`}
          aria-pressed={watching}
          aria-label={watching ? `Remove ${bag.name} from watchlist` : `Add ${bag.name} to watchlist`}
          title={watching ? 'Watching (saved in this browser)' : 'Watch (saved in this browser)'}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleWatch(bag.id);
          }}
        >
          <Star size={15} fill={watching ? 'currentColor' : 'none'} />
        </button>
      </div>

      <div className="bcv-chips">
        {topAssets.map((pos, i) => (
          <span key={pos.symbol} className="bcv-chip mono" title={`${pos.symbol} · ${pos.weight}%`}>
            <span className="bcv-dot" style={{ background: allocationColor(i) }} />
            {pos.symbol} {pos.weight}%
          </span>
        ))}
        {othersWeight > 0 && (
          <span className="bcv-chip mono">
            <span className="bcv-dot" style={{ background: 'var(--mute)' }} />
            Others {Math.round(othersWeight * 100) / 100}%
          </span>
        )}
      </div>

      <div className="bcv-numbers">
        <div>
          <div className={`bcv-ret mono ${change === null ? '' : change >= 0 ? 'pos' : 'neg'}`} title={returnsBasis(bag)}>{formatReturn(change)}</div>
          <span className="l">{change === null ? 'No return yet' : `Return, ${period}${pricedOn(bag) ? ` to ${pricedOn(bag)}` : ''}`}</span>
        </div>
        {risk && (
          <span className={`bag-risk-chip risk-${risk.level.toLowerCase()}`} title={`${risk.reasons.join(' · ')}. Rule-based estimate from the composition, not investment advice.`}>
            {risk.level} risk
          </span>
        )}
      </div>

      <div className="bcv-meta">
        <span className="bcv-chain">{bag.chains.join(' · ')}</span>
        <span>${formatUsdCompact(bag.tvl)} invested</span>
        <span>{formatCompact(holders)} {holders === 1 ? 'holder' : 'holders'}</span>
        {/* The full check is on the Bag page; a card only speaks up when something is off. */}
        {(bag.verification?.pendingOutflows ?? 0) > 0 && <VerificationBadge verification={bag.verification} />}
      </div>

      <div className="bag-actions">
        <button
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setShowInvest(true);
          }}
          className="btn btn-primary"
        >
          Invest
        </button>
      </div>
    </Link>
    {showInvest && (
      <PurchasePreviewModal bagId={bag.id} bagName={bag.name} onClose={() => setShowInvest(false)} />
    )}
    </>
  );
}

