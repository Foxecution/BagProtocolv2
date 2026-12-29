'use client';

import type { ReactNode } from 'react';
import { isRunning, planFacts, planState } from '@/lib/stellar/plans';
import type { PlanRow } from '@/lib/stellar/use-plans';

/** One automatic plan: what it is doing, its limits, and for its owner the ways to stop it or run it now. */
export function PlanCard({ row, title, busy, onStop, onRun }: { row: PlanRow; title?: ReactNode; busy: boolean; onStop?: () => void; onRun?: () => void }) {
  const { plan, position } = row;
  const now = Math.floor(Date.now() / 1000);
  const running = isRunning(plan, now);
  return (
    <div className="stellar-plan" data-testid={`plan-${plan.id}`}>
      {title && <p className="stellar-plan-title">{title}</p>}
      <p className={running ? '' : 'pf-sub'}>{planState(plan, now, position)}</p>
      <ul className="pf-note">
        {planFacts(plan).map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
      </ul>
      {running && onStop && onRun && (
        <div className="swap-actions" style={{ marginTop: 10 }}>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onStop}>Stop</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRun} title="Sends the run from your own wallet, without BAG’s bot">Run it now</button>
        </div>
      )}
    </div>
  );
}
