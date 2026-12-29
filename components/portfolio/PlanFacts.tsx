import type { ReactNode } from 'react';

export interface PlanFact {
  label: string;
  value: ReactNode;
  /** Something is not as it should be. */
  warn?: string | false;
}

/** One automatic plan, on any network: which bag, what it is doing, and its limits. */
export function PlanFacts({ title, network, state, facts, children }: { title: ReactNode; network: string; state: string; facts: PlanFact[]; children?: ReactNode }) {
  return (
    <div className="create3-card plan-card">
      <div className="plan-head">
        <b>{title}</b>
        <span className="bag-chain-tag">{network}</span>
      </div>
      <p className="plan-state">{state}</p>
      <dl className="plan-facts">
        {facts.map((f) => (
          <div key={f.label}>
            <dt>{f.label}</dt>
            <dd>
              {f.value}
              {f.warn && <small className="pf-warn">{f.warn}</small>}
            </dd>
          </div>
        ))}
      </dl>
      {children}
    </div>
  );
}
