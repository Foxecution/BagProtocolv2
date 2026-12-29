// Who controls the money. Each line is a property of the contracts
// (contracts/BagComposer.sol, dca/BagDcaExecutor.sol, rebalance/BagRebalanceExecutor.sol,
// stellar/contracts/strategy) or a plain limit of the project today.

const RULES = [
  { t: 'BAG never holds your money', b: 'What you buy goes to your own wallet. BAG never pools deposits and never signs for you.' },
  { t: 'You set the limits', b: 'Automatic buying can’t go over the amount, the number of purchases or the dates you signed. BAG’s own bot can’t either.' },
  { t: 'Rebalancing has to be worth it', b: 'If it would cost more than the limit you set, it doesn’t run.' },
  { t: 'You can stop any time', b: 'Cancel on the network itself, with or without this website.' },
];

export default function Control() {
  return (
    <section id="control" className="wrap">
      <div className="lp-control" data-reveal>
        <div>
          <h2>It works for you, inside the limits you sign.</h2>
          <p className="lp-warning">
            <b>Good to know:</b> the contracts have not had an independent audit. Lending also depends on
            outside protocols, Aave and Blend. That is why BAG stays on test networks for now.
          </p>
        </div>
        <ul>
          {RULES.map((r) => (
            <li key={r.t}>
              <h3>{r.t}</h3>
              <p>{r.b}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
