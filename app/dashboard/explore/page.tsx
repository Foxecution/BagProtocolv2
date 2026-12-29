'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { InvestTabs } from '@/components/app/InvestTabs';
import { FeaturedBags } from '@/components/app/FeaturedBags';

// The header search lands here as ?q=…; FeaturedBags starts from it.
function ExploreWithQuery() {
  const q = useSearchParams()?.get('q') ?? undefined;
  return <FeaturedBags initialQuery={q} heading={null} />;
}

export default function ExplorePage() {
  return (
    <main className="min-h-screen bg-black">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-10">
        <div className="page-head">
          <h1>Invest</h1>
          <p>A bag is a ready-made mix of assets. Pick one, type an amount, and you own everything in it.</p>
        </div>
        <InvestTabs active="bags" />
        <Suspense fallback={<FeaturedBags heading={null} />}>
          <ExploreWithQuery />
        </Suspense>
      </div>
    </main>
  );
}
