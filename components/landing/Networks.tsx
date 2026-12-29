import { FEATURES, LANDING_NETWORKS, STATE_LABEL, type FeatureState } from '@/lib/landing/feature-status';

// Feature by network, straight from lib/landing/feature-status.ts.

const LEGEND: { state: FeatureState; text: string }[] = [
  { state: 'tested', text: 'a real test-network transaction went through, signed with test keys' },
  { state: 'ready', text: 'built and deployed' },
  { state: 'building', text: 'being built now' },
];

export default function Networks() {
  const notes = FEATURES.filter((f) => f.note);
  const shown = new Set(FEATURES.flatMap((f) => Object.values(f.states)));
  return (
    <section className="wrap" id="networks">
      <div className="section-head" data-reveal>
        <h2>Four networks, and exactly what works on each.</h2>
        <p>
          BAG runs on test networks only. The tokens there are free and worth nothing, so you can try
          everything without risking money.
        </p>
      </div>
      <div className="lp-matrix-scroll" data-reveal tabIndex={0} role="region" aria-label="Features by network">
        <table className="lp-matrix">
          <thead>
            <tr>
              <th scope="col">Feature</th>
              {LANDING_NETWORKS.map((n) => (
                <th scope="col" key={n.id}>
                  <i style={{ background: n.color }} aria-hidden="true" />
                  {n.name}
                  <span>{n.testnet}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {FEATURES.map((f) => (
              <tr key={f.id}>
                <th scope="row">{f.name}</th>
                {LANDING_NETWORKS.map((n) => (
                  <td key={n.id} data-network={n.name}>
                    <span className={`lp-state ${f.states[n.id]}`}>{STATE_LABEL[f.states[n.id]]}</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="lp-matrix-notes">
        <p>
          {LEGEND.filter((l) => shown.has(l.state)).map((l) => (
            <span key={l.state}>
              <b>{STATE_LABEL[l.state]}:</b> {l.text}.{' '}
            </span>
          ))}
        </p>
        {notes.map((f) => (
          <p key={f.id}>
            <b>{f.name}:</b> {f.note}
          </p>
        ))}
      </div>
    </section>
  );
}
