'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Address } from '@stellar/stellar-sdk';
import { PlanFacts, type PlanFact } from '@/components/portfolio/PlanFacts';
import { networkName } from '@/lib/config/networks';
import { STELLAR_CASH, stellarBagId, stellarSymbol } from '@/lib/config/stellar';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { autopilot, day, every, isRunning, pct, planState, when } from '@/lib/stellar/plans';
import { usePlanActions } from '@/lib/stellar/use-plan-actions';
import { useStellarPlans, type PlanRow } from '@/lib/stellar/use-plans';
import { ActionNote } from './ActionNote';

/** What the plan contract may still take of a token. Plans that spend the same token share it. */
const allowanceOf = (token: string, owner: string) =>
  bagClient.read<bigint>(token, 'allowance', Address.fromString(owner).toScVal(), Address.fromString(autopilot.address).toScVal());

type Approval = { token: string; left: bigint };

function factsOf({ plan }: PlanRow, approvals: Approval[] | undefined, now: number): PlanFact[] {
  const left = approvals?.map((a) => `${showUnits(a.left, 2)} ${stellarSymbol(a.token)}`).join(', ') ?? '—';
  const shared: PlanFact[] = [
    { label: 'Last run', value: plan.lastRunAt ? when(plan.lastRunAt) : 'Not yet' },
    { label: 'Dates', value: `${day(plan.createdAt)} to ${day(plan.terms.expiresAt)}` },
  ];
  if (plan.kind === 'dca') {
    const t = plan.terms;
    const symbol = stellarSymbol(t.tokenIn);
    const next = plan.lastRunAt + t.period;
    return [
      { label: 'Budget', value: `${showUnits(t.amount * BigInt(plan.runs), 2)} of ${showUnits(t.amount * BigInt(t.runs), 2)} ${symbol} spent` },
      { label: 'Limit', value: `${showUnits(t.amount, 2)} ${symbol} at most every ${every(t.period)}` },
      { label: 'Next run', value: t.dropBps > 0 ? 'When the price is reached' : plan.lastRunAt && next > now ? when(next) : 'At the next check' },
      ...shared,
      { label: 'Allowance left', value: left },
    ];
  }
  const t = plan.terms;
  return [
    { label: 'Budget', value: `${plan.runs} of ${t.maxRuns} runs used` },
    { label: 'Limit', value: `${showUnits(t.maxPerRun, 2)} ${STELLAR_CASH.symbol} each time` },
    { label: 'Next run', value: `When ${pct(t.minDriftBps)} off target` },
    ...shared,
    { label: 'Allowance left', value: left },
  ];
}

/** The automatic plans an address has running on Stellar, for the portfolio. Only its own wallet can stop or run them. */
export function StellarPlans({ address, onChanged, onCount }: { address: string; onChanged: () => void; onCount: (n: number | null) => void }) {
  const { rows, error, refresh } = useStellarPlans(address);
  const { status, busy, signer, stop, runNow } = usePlanActions(async () => {
    await refresh();
    onChanged();
  });
  const [names, setNames] = useState<ReadonlyMap<number, string>>(new Map());
  const [approvals, setApprovals] = useState<ReadonlyMap<number, Approval[]>>(new Map());
  const now = Math.floor(Date.now() / 1000);
  const running = rows?.filter((r) => isRunning(r.plan, now)) ?? [];
  const known = !!rows && !error;
  useEffect(() => onCount(known ? running.length : null), [onCount, known, running.length]);

  useEffect(() => {
    let cancelled = false;
    for (const { plan } of (rows ?? []).filter((r) => isRunning(r.plan, Math.floor(Date.now() / 1000)))) {
      void (async () => {
        const bag = await bagClient.getBag(plan.terms.bagId);
        if (!cancelled) setNames((m) => new Map(m).set(plan.terms.bagId, bag.name));
        const tokens = plan.kind === 'dca' ? [plan.terms.tokenIn] : bag.assets.map((a) => a.token);
        const list = await Promise.all(tokens.map(async (token) => ({ token, left: await allowanceOf(token, plan.owner) })));
        if (!cancelled) setApprovals((m) => new Map(m).set(plan.id, list));
      })().catch(() => undefined); // the number is shown instead of the name, and "—" for what could not be read
    }
    return () => {
      cancelled = true;
    };
  }, [rows]);

  const own = signer?.address === address;
  return (
    <>
      {error && (
        <p role="alert" className="pf-note pf-down">
          Your plans on Stellar could not be read: {error} <button type="button" className="pf-link" onClick={() => void refresh()}>Retry</button>
        </p>
      )}
      {running.map((row) => {
        const { plan } = row;
        const id = plan.terms.bagId;
        return (
          <PlanFacts
            key={plan.id}
            title={
              <>
                <Link href={`/dashboard/bag/${stellarBagId(id)}`}>{names.get(id) ?? `Bag ${id}`}</Link> · {plan.kind === 'dca' ? 'Automatic buying' : 'Automatic rebalancing'}
              </>
            }
            network={networkName('stellar')}
            state={planState(plan, now, row.position)}
            facts={factsOf(row, approvals.get(plan.id), now)}
          >
            {own ? (
              <div className="swap-actions">
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void stop(plan)}>Stop</button>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void runNow(plan)} title="Sends the run from your own wallet, without BAG’s bot">Run it now</button>
              </div>
            ) : (
              <p className="pf-note">Connect this address in your Stellar wallet to stop or run this plan.</p>
            )}
          </PlanFacts>
        );
      })}
      <ActionNote status={status} />
    </>
  );
}
