'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AutomationPanel, stateText } from '@/components/bags/AutomationPanel';
import { fromBigJson } from '@/lib/automation/json';
import type { PlanApproval, PortfolioPlan, PortfolioPlans } from '@/lib/automation/portfolio';
import { isAppNetwork, networkName } from '@/lib/config/networks';
import { PlanFacts, type PlanFact } from './PlanFacts';

// The automatic plans on Robinhood Chain, Base and Arbitrum. Stopping, running and allowances are the bag page's own
// panel (components/bags/AutomationPanel.tsx), opened in place.

const when = (s: number) => new Date(s * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const day = (s: number) => new Date(s * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' });
const num = (v: string) => Number(v).toLocaleString('en-US', { maximumFractionDigits: Number(v) < 1 ? 6 : 2 });
const DAY = 86_400;
const every = (s: number) => (s === DAY ? 'day' : s === 7 * DAY ? 'week' : `${Math.round(s / DAY)} days`);

const approved = (list: PlanApproval[]) => (list.some((a) => a.amount === null) ? 'Could not be read' : list.map((a) => `${num(a.amount!)} ${a.symbol}`).join(', '));

export function planFactsOf(p: PortfolioPlan, now = Date.now() / 1000): PlanFact[] {
  const last: PlanFact = { label: 'Last run', value: p.lastRunAt === undefined ? 'Could not be read' : p.lastRunAt === null ? 'Not yet' : when(p.lastRunAt) };
  const ends: PlanFact = { label: 'Dates', value: `${day(p.terms.startsAt)} to ${day(p.terms.expiresAt)}` };
  const stopped = !p.active;
  if (p.kind === 'DCA') {
    const t = p.terms;
    const open = Math.max(0, Number(t.total) - Number(p.spent));
    const allowance = p.allowances[0]?.amount;
    return [
      { label: 'Budget', value: `${num(p.spent)} of ${num(t.total)} ${t.symbol} spent` },
      { label: 'Limit', value: `${num(t.perRun)} ${t.symbol} at most every ${every(t.periodSeconds)}` },
      { label: 'Next run', value: stopped ? 'None' : t.dropBps !== null ? 'When the price is reached' : p.nextAt !== null && p.nextAt > now ? when(p.nextAt) : 'At the next check' },
      last,
      ends,
      { label: 'Allowance left', value: approved(p.allowances), warn: !stopped && allowance != null && Number(allowance) < open && `Less than the ${num(String(open))} ${t.symbol} still planned` },
    ];
  }
  const t = p.terms;
  return [
    { label: 'Budget', value: `${p.movedUsd === null ? 'Up to' : `$${num(p.movedUsd)} of`} $${num(t.maxTotalUsd)}${p.movedUsd === null ? '' : ' moved'}` },
    { label: 'Limit', value: `$${num(t.maxPerRunUsd)} each time` },
    { label: 'Next run', value: stopped ? 'None' : `When ${t.minDriftBps / 100}% off target` },
    last,
    ends,
    { label: 'Allowance left', value: approved(p.allowances), warn: !stopped && p.allowances.some((a) => a.amount !== null && Number(a.amount) === 0) && 'A token has none left' },
  ];
}

/** An ended plan is listed for what it left behind: a signature that still works, a token approval, or both. */
export function planStateOf(p: PortfolioPlan): string {
  if (p.active) return stateText(p);
  const signature =
    p.state !== 'STOPPED' ? `${stateText(p)}.`
    : p.revoked === false ? 'Stopped, but the permission you signed is still valid on chain. Open Manage to end it.'
    : p.revoked === null ? 'Stopped. Whether the permission you signed has ended could not be read.'
    : 'Stopped.';
  if (p.approvals === null) return `${signature} Whether a token approval is left could not be read.`;
  if (p.approvals.length === 0) return signature;
  return `${signature} The contract is still approved for ${p.approvals.map((a) => `${num(a.left)} ${a.symbol}`).join(', ')}. Open Manage to take it back.`;
}

export function EvmPlans({ onCount }: { onCount: (n: number | null) => void }) {
  const [data, setData] = useState<PortfolioPlans | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/portfolio/plans', { credentials: 'same-origin' });
      const body = fromBigJson<PortfolioPlans & { error?: string }>(await res.text());
      if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status}).`);
      setData(body);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);
  const plans = data?.plans ?? [];
  const known = data !== null && !error && data.unavailable.length === 0;
  useEffect(() => onCount(known ? plans.length : null), [onCount, known, plans.length]);

  const manage = (id: string) => {
    // What was changed in the panel shows once it is closed again.
    if (open === id) void load();
    setOpen(open === id ? null : id);
  };

  return (
    <>
      {error && (
        <p role="alert" className="pf-note pf-down">
          {error}{' '}
          <button type="button" className="pf-link" onClick={() => void load()}>
            Retry
          </button>
        </p>
      )}
      {data && data.unavailable.length > 0 && (
        <p role="alert" className="pf-note pf-down">
          Plans on {data.unavailable.map((n) => (isAppNetwork(n) ? networkName(n) : n)).join(', ')} could not be read right now.
        </p>
      )}
      {plans.map((p) => (
        <PlanFacts
          key={p.id}
          title={
            <>
              <Link href={`/dashboard/bag/${p.bagId}`}>{p.bagName}</Link> · {p.kind === 'DCA' ? 'Automatic buying' : 'Automatic rebalancing'}
            </>
          }
          network={isAppNetwork(p.chain) ? networkName(p.chain) : p.chain}
          state={planStateOf(p)}
          facts={planFactsOf(p)}
        >
          <button type="button" className="btn btn-ghost" aria-expanded={open === p.id} onClick={() => manage(p.id)}>
            {open === p.id ? 'Close' : p.active ? 'Manage or stop' : 'Manage'}
          </button>
          {open === p.id && <AutomationPanel bagId={p.bagId} planId={p.id} />}
        </PlanFacts>
      ))}
    </>
  );
}
