'use client';

import Link from 'next/link';

/** The two ways to invest, at the top of both pages: one bag, or one payment spread over several places. */
export function InvestTabs({ active }: { active: 'bags' | 'octopus' }) {
  return (
    <nav className="invest-tabs" aria-label="Ways to invest">
      <Link href="/dashboard/explore" aria-current={active === 'bags' ? 'page' : undefined}>
        Bags
        <small>Pick one ready-made mix</small>
      </Link>
      <Link href="/dashboard/octopus" aria-current={active === 'octopus' ? 'page' : undefined}>
        Octopus
        <small>One payment, many places</small>
      </Link>
    </nav>
  );
}
