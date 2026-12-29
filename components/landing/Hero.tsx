'use client';

import Link from 'next/link';
import { useState } from 'react';
import ArrowIcon from '@/components/ui/ArrowIcon';

// -----------------------------------------------------------------------------
// Hero: one amount reaching several places at once. The card is an example and
// says so; the split is display arithmetic. It shows money spread over BAG, not
// one cross-network order: each network has its own signature, which the note
// under the card states.
// -----------------------------------------------------------------------------

const ARMS = [
  { share: 40, what: 'Tech stocks basket', where: 'Robinhood Chain', color: '#3CD458' },
  { share: 25, what: 'Lending on Aave', where: 'Base', color: '#3B7BFF' },
  { share: 20, what: 'Tech and gold basket', where: 'Stellar', color: '#F2C94C' },
  { share: 15, what: 'Waits for the next automatic buy', where: 'Arbitrum', color: '#28A0F0' },
];

const ROW = 68;

const usd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 100 ? 0 : 2 });

export default function Hero() {
  const [input, setInput] = useState('1000');
  const amount = Number(input.replace(/,/g, ''));
  const valid = Number.isFinite(amount) && amount > 0;
  const height = ROW * ARMS.length;

  return (
    <section className="hero wrap" aria-labelledby="hero-title">
      <div className="hero-grid lp-hero-grid">
        <div>
          <span className="eyebrow">
            <span className="dot"></span>Running on four test networks
          </span>
          <h1 id="hero-title">
            Put your money to work.
            <br />
            <span className="accent">Everywhere, from one app.</span>
          </h1>
          <p className="lead">
            Swap, buy whole baskets, pay from another network, buy automatically and earn interest.
            BAG finds the route, and you sign from your own wallet.
          </p>
          <div className="hero-ctas">
            <Link className="btn btn-primary btn-lg" href="/dashboard">
              Launch App
              <ArrowIcon />
            </Link>
            <a className="btn btn-ghost btn-lg" href="#networks">
              See what works where
            </a>
          </div>
          <span className="hero-sub">Robinhood Chain · Base · Arbitrum · Stellar. Test money only.</span>
        </div>

        <div className="hero-card-stage" data-reveal>
          <div className="lp-plan">
            <div className="hpc-head">
              <h2 className="lp-plan-title">Where your money could go</h2>
              <span className="hpc-example-badge">EXAMPLE</span>
            </div>
            <label className="demo-amount">
              <span className="hpc-invest-label">Amount (USD)</span>
              <span className="demo-amount-field">
                <span aria-hidden="true">$</span>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  value={input}
                  placeholder="Enter amount"
                  onChange={(e) => setInput(e.target.value.replace(/[^0-9.,]/g, '').slice(0, 12))}
                />
              </span>
            </label>
            <div className="lp-arms">
              <svg width="44" height={height} viewBox={`0 0 44 ${height}`} aria-hidden="true">
                {ARMS.map((a, i) => {
                  const y = ROW * i + ROW / 2;
                  const d = `M10 0 C10 ${y * 0.7}, 8 ${y}, 42 ${y}`;
                  return (
                    <g key={a.where} fill="none" strokeLinecap="round">
                      <path d={d} className="lp-arm" strokeWidth={1.5 + a.share / 10} />
                      <path d={d} className="lp-arm-flow" strokeWidth={1.5} />
                    </g>
                  );
                })}
              </svg>
              <ul>
                {ARMS.map((a) => (
                  <li key={a.where} style={{ height: ROW }}>
                    <span className="lp-arm-what">
                      <b>{a.what}</b>
                      <span>
                        <i style={{ background: a.color }} aria-hidden="true" />
                        {a.where}
                      </span>
                    </span>
                    <span className="lp-arm-sum">
                      <b>{valid ? usd((amount * a.share) / 100) : '—'}</b>
                      <span>{a.share}%</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <p className="demo-note">An example split. You choose the places, and sign on each network.</p>
          </div>
        </div>
      </div>
    </section>
  );
}
