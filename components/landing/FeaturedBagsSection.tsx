'use client';

import Link from 'next/link';
import { usePublicBags } from '@/hooks/usePublicBags';
import { bagDisplayName } from '@/lib/bag-display-name';

// REAL published baskets from GET /api/bags. No mock fallback on the home page.

const BAR_COLOR_BY_INDEX = ['var(--gold)', 'var(--emerald)', 'var(--bronze)', 'var(--ink-soft)'];

export default function FeaturedBagsSection() {
  const { bags, isLoading, isError, isNotConfigured } = usePublicBags();
  const featured = bags.slice(0, 6);

  return (
    <section className="wrap" id="featured-bags">
      <div className="section-head" data-reveal>
        <h2>Baskets people have published.</h2>
        <p>Open one to see what it holds, who made it and how it has done. Then buy it, or copy it and make it yours.</p>
      </div>

      {isLoading && <p className="landing-bag-empty">Loading baskets…</p>}

      {/* Live data only: /api/bags (Supabase, ACTIVE = deployed Bags). There is no mock fallback on the homepage. */}
      {!isLoading && isNotConfigured && (
        <div className="landing-bag-empty" role="status">
          This deployment isn&apos;t connected to the protocol database, so there are no live baskets to show here.
        </div>
      )}

      {!isLoading && isError && !isNotConfigured && (
        <div className="landing-bag-error" role="alert">
          Couldn&apos;t load the baskets. Try again in a moment.
        </div>
      )}

      {!isLoading && !isError && featured.length === 0 && (
        <div className="landing-bag-empty">
          No baskets have been published yet. <Link href="/dashboard/create">Create the first one</Link>.
        </div>
      )}

      {!isLoading && !isError && featured.length > 0 && (
        <div className="landing-bag-grid" data-reveal>
          {featured.map((bag) => {
            const topAssets = [...bag.composition].sort((a, b) => b.weight - a.weight).slice(0, 3);
            return (
              <Link href={`/dashboard/bag/${bag.id}`} className="landing-bag-card" key={bag.id}>
                <div className="lbc-name">{bagDisplayName(bag)}</div>
                <div className="lbc-creator">{bag.creator?.name ?? 'Unknown creator'}</div>
                <div className="lbc-composition">
                  {topAssets.map((asset, i) => (
                    <div className="lbc-asset-row" key={asset.symbol}>
                      <span className="lbc-weight">{asset.weight}%</span>
                      <div className="lbc-track">
                        <div
                          className="lbc-track-fill"
                          style={{ width: `${Math.min(100, asset.weight)}%`, background: BAR_COLOR_BY_INDEX[i % BAR_COLOR_BY_INDEX.length] }}
                        />
                      </div>
                      <span>{asset.symbol}</span>
                    </div>
                  ))}
                </div>
                <div className="lbc-foot">
                  <span>{bag.composition.length} asset{bag.composition.length === 1 ? '' : 's'}</span>
                  <span>View basket</span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}
