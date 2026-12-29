import Link from 'next/link';

// Creators: publish a basket, others buy or copy it, the author is paid.
// Numbers are protocol constants: FORK_ROYALTY_FEE_SHARE_BPS = 2000
// (lib/config/rewards.ts, = RedeemSettlement.FORK_ROYALTY_SHARE_BPS) and
// MAX_PERFORMANCE_FEE_BPS = 3000 (types/basket-protocol.ts). The fee is charged
// only on a seller's realized gain and is locked once outside capital arrives
// (migration 0033). RedeemSettlement pays it in the sale's transaction, and on a
// fork splits it: the root creator's share, the rest to the fork's creator.

const CHAIN = [
  { creator: 'Creator A', name: 'AI Infrastructure', assets: 'NVDA · MSFT · AMD' },
  { creator: 'Creator B', name: 'AI + Semiconductors', assets: 'NVDA · AMD · TSM · ASML' },
  { creator: 'Creator C', name: 'AI + Semis + Crypto', assets: 'NVDA · TSM · ETH · BTC' },
];

const GUARANTEES = [
  'No profit, no fee',
  'The fee is locked once other people invest',
  'A copy’s royalty costs its investors nothing extra',
];

export default function CreatorFi() {
  return (
    <section id="creators" className="wrap">
      <div className="section-head" data-reveal>
        <h2>Good at picking? Publish a basket and earn from it.</h2>
        <p>
          Choose the assets and weights and set your fee. Others can buy your basket, or copy it and
          publish their own version, which always points back to yours.
        </p>
      </div>

      <figure className="lineage-fig" data-reveal>
        <ol className="lineage-chain">
          {CHAIN.map((node, i) => (
            <li key={node.name} className={i === 0 ? 'root' : ''}>
              {i > 0 && (
                <span className="fork-edge mono" aria-hidden="true">
                  copy
                </span>
              )}
              <div className="lineage-node">
                <span className="ln-creator">{node.creator}</span>
                <span className="ln-name">{node.name}</span>
                <span className="ln-assets">{node.assets}</span>
              </div>
            </li>
          ))}
        </ol>
        <figcaption className="lineage-royalty">
          When Creator B or C earns a fee on a sale, 20% of it goes to Creator A in the same transaction.{' '}
          <span className="lineage-example">Illustrative example.</span>
        </figcaption>
      </figure>

      <div className="reward-cards" data-reveal>
        <div className="reward-card">
          <div className="rc-num">0–30%</div>
          <h3>of an investor’s profit, set by you</h3>
          <p>Taken only when someone sells your basket at a gain, and only from that gain.</p>
        </div>
        <div className="reward-card">
          <div className="rc-num">20%</div>
          <h3>of the fee every copy of your basket earns</h3>
          <p>It comes out of the copier’s fee. Copies of copies still pay the original creator.</p>
        </div>
      </div>

      <ul className="reasons guarantees" data-reveal aria-label="Rules for creator fees">
        {GUARANTEES.map((g) => (
          <li className="reason-chip" key={g}>
            <span className="check" aria-hidden="true">✓</span>
            {g}
          </li>
        ))}
      </ul>
      <p className="lp-after">
        <Link className="btn btn-ghost" href="/dashboard/create">
          Create a basket
        </Link>
      </p>
    </section>
  );
}
