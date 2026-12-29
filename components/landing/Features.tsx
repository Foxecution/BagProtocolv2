import Link from 'next/link';
import { networksIn } from '@/lib/landing/feature-status';

// What a person can do in BAG. The line under each card comes from
// lib/landing/feature-status.ts: where it was really tried, nothing more.

interface Feature {
  /** Row in feature-status.ts; without one the card makes no per-network claim. */
  status?: string;
  title: string;
  body: string;
  href: string;
  link: string;
}

// The published "Octopus" strategy on Stellar testnet (stellar/scripts/strategy.mjs).
const ARMS = [
  { name: 'Tech & Gold basket', share: 40 },
  { name: 'Half Cash basket', share: 30 },
  { name: 'Lending in Blend', share: 30 },
];

const FEATURES: Feature[] = [
  {
    title: 'Swap',
    body: 'BAG’s own engine compares the pools and takes the better route. Trade many tokens for one, or one for many.',
    href: '/dashboard/swap',
    link: 'Open Swap',
  },
  {
    status: 'basket',
    title: 'Baskets',
    body: 'Buy a whole portfolio in one transaction. Every asset arrives at its minimum or nothing happens.',
    href: '/dashboard/explore',
    link: 'Explore baskets',
  },
  {
    status: 'cross-network',
    title: 'Pay from another network',
    body: 'Hold USDC on one network and buy a basket on another. If the purchase can’t happen in time, you can take the money back.',
    href: '#networks',
    link: 'See the networks',
  },
  {
    status: 'automatic',
    title: 'Automatic buying',
    body: 'Buy every week, or when the basket gets cheaper by the amount you choose. You set the budget and the end date.',
    href: '/dashboard/explore',
    link: 'Pick a basket',
  },
  {
    status: 'earn',
    title: 'Earn while you wait',
    body: 'Lend what a basket holds, or the money waiting for its next purchase, and withdraw it when you want.',
    href: '/dashboard/portfolio',
    link: 'Open Portfolio',
  },
  {
    title: 'One portfolio',
    body: 'Baskets, interest and profit or loss from all four networks on one screen, read from the networks themselves.',
    href: '/dashboard/portfolio',
    link: 'Open Portfolio',
  },
];

export default function Features() {
  return (
    <section id="features" className="wrap">
      <div className="section-head" data-reveal>
        <h2>One app instead of five.</h2>
        <p>
          Swapping, bridging, building a portfolio, repeating a purchase and lending usually mean five
          sites. In BAG they work on the same money.
        </p>
      </div>
      <div className="lp-octopus" data-reveal>
        <div>
          <h3>Octopus</h3>
          <p>
            One payment reaches several baskets and lending at once, with one signature. Bring back a part or
            all of it the same way, and see what each arm earned or lost.
          </p>
          <p className="lp-tested">Tested on {networksIn('octopus', 'tested').join(', ')}</p>
          <Link className="btn btn-primary" href="/dashboard/octopus">
            Open Octopus
          </Link>
        </div>
        <ul aria-label="The Octopus plan on Stellar testnet">
          {ARMS.map((a) => (
            <li key={a.name}>
              <span>{a.name}</span>
              <b>{a.share}%</b>
              <i style={{ width: `${a.share}%` }} aria-hidden="true" />
            </li>
          ))}
        </ul>
      </div>
      <ul className="lp-features" data-reveal>
        {FEATURES.map((f) => {
          const tested = f.status ? networksIn(f.status, 'tested') : [];
          return (
            <li key={f.title}>
              <h3>{f.title}</h3>
              <p>{f.body}</p>
              {tested.length > 0 && <p className="lp-tested">Tested on {tested.join(', ')}</p>}
              {f.href.startsWith('#') ? <a href={f.href}>{f.link}</a> : <Link href={f.href}>{f.link}</Link>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
