'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { stellarBagId } from '@/lib/config/stellar';
import { bagClient } from '@/lib/stellar/client';
import { isRunning } from '@/lib/stellar/plans';
import { usePlanActions } from '@/lib/stellar/use-plan-actions';
import { useStellarPlans } from '@/lib/stellar/use-plans';
import { ActionNote } from './ActionNote';
import { PlanCard } from './PlanCard';

/** The automatic plans an address has running on Stellar, for the portfolio. Only its own wallet can stop or run them. */
export function StellarPlans({ address, onChanged }: { address: string; onChanged: () => void }) {
  const { rows, error, refresh } = useStellarPlans(address);
  const { status, busy, signer, stop, runNow } = usePlanActions(async () => {
    await refresh();
    onChanged();
  });
  const [names, setNames] = useState<ReadonlyMap<number, string>>(new Map());
  const running = rows?.filter((r) => isRunning(r.plan, Math.floor(Date.now() / 1000))) ?? [];
  const ids = [...new Set(running.map((r) => r.plan.terms.bagId))].join();
  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    void Promise.all(ids.split(',').map(async (id) => [Number(id), (await bagClient.getBag(Number(id))).name] as const))
      .then((list) => !cancelled && setNames(new Map(list)))
      .catch(() => undefined); // the number is shown instead
    return () => {
      cancelled = true;
    };
  }, [ids]);

  if (!error && !running.length && !status) return null;
  const own = signer?.address === address;
  return (
    <div style={{ marginTop: 40 }}>
      <span className="section-label">Automatic plans on Stellar</span>
      {error && (
        <p role="alert" className="pf-note pf-down">
          Your plans could not be read: {error} <button type="button" className="pf-link" onClick={() => void refresh()}>Retry</button>
        </p>
      )}
      <div className="stellar-plans">
        {running.map((row) => {
          const id = row.plan.terms.bagId;
          const title = (
            <>
              <Link href={`/dashboard/bag/${stellarBagId(id)}`}>{names.get(id) ?? `Bag ${id}`}</Link> · {row.plan.kind === 'dca' ? 'Automatic buying' : 'Automatic rebalancing'}
            </>
          );
          return (
            <div key={row.plan.id} className="create3-card">
              <PlanCard row={row} title={title} busy={busy} {...(own && { onStop: () => void stop(row.plan), onRun: () => void runNow(row.plan) })} />
            </div>
          );
        })}
      </div>
      {running.length > 0 && !own && <p className="pf-note">Connect this address in your Stellar wallet to stop or run a plan.</p>}
      <ActionNote status={status} />
    </div>
  );
}
