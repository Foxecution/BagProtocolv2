// What BAG runs itself and what it relies on. Named openly, because each outside
// part is something a user depends on.

const PARTS = [
  {
    name: 'BAG’s own',
    items: ['Route search across Uniswap and Soroswap pools', 'The contract that runs many swaps as one', 'Automatic buying and rebalancing', 'Baskets, copies and creator fees'],
  },
  {
    name: 'Outside protocols',
    items: ['Uniswap and Soroswap pools, for trading', 'Circle, Across and LayerZero, for moving money between networks', 'Aave and Blend, for lending'],
  },
  {
    name: 'For developers',
    items: ['bag.json, an open format for baskets', 'SDKs for EVM networks and Stellar', 'A read-only MCP server for AI tools', 'An API for other wallets, built and still switched off'],
  },
];

export default function Architecture() {
  return (
    <section id="architecture" className="wrap">
      <div className="section-head" data-reveal>
        <h2>Our own engine, and open about the rest.</h2>
        <p>Routing and execution run on BAG’s own contracts. The pools, the bridges and the lending come from others.</p>
      </div>
      <ul className="arch-grid" data-reveal>
        {PARTS.map((p) => (
          <li className="arch-card" key={p.name}>
            <h3>{p.name}</h3>
            <ul>
              {p.items.map((it) => (
                <li key={it}>{it}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}
