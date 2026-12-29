// The three EVM test networks of lib/config/chains.ts, and Stellar's. A Bag is deployed on one chain;
// the strategy model, format and tooling are the same on all of them.

const CHAINS = [
  { name: 'Robinhood Chain Testnet', id: '46630', color: '#3CD458' },
  { name: 'Base Sepolia', id: '84532', color: '#3B7BFF' },
  { name: 'Arbitrum Sepolia', id: '421614', color: '#28A0F0' },
  { name: 'Stellar Testnet', id: 'testnet', color: '#F2C94C' },
];

export default function Networks() {
  return (
    <section className="wrap" id="networks">
      <div className="section-head" data-reveal>
        <span className="kicker">Multi-chain</span>
        <h2>One strategy layer. Four chains.</h2>
        <p>
          The same strategy model runs on every supported chain. Each Bag is deployed on the
          network its creator chooses. BAG runs on test networks only: the tokens there are free and
          worth nothing.
        </p>
      </div>
      <ul className="chain-grid" data-reveal>
        {CHAINS.map((c) => (
          <li className="chain-card" key={c.name}>
            <span className="chain-dot" style={{ background: c.color }} aria-hidden="true" />
            <h3>{c.name}</h3>
            <dl>
              <div>
                <dt className="mono">chain id</dt>
                <dd className="mono">{c.id}</dd>
              </div>
              <div>
                <dt className="mono">assets</dt>
                <dd>Test tokens</dd>
              </div>
              <div>
                <dt className="mono">execution</dt>
                <dd>BAG Composer</dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
