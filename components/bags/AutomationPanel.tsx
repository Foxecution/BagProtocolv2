'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, CalendarClock, Check, Loader2, Scale } from 'lucide-react';
import { useWallet } from '@/lib/wallet-context';
import { fromBigJson, toBigJson } from '@/lib/automation/json';
import type { planView, PreparedPlan } from '@/lib/automation/service';
import { ensureErc20AllowanceOnChain, getBrowserWalletClientForChain, lowerErc20AllowanceOnChain, sendAndConfirmTransaction, sendComposerTransaction } from '@/lib/blockchain/wallet-client';
import { PlanYield } from '@/components/yield/PlanYield';
import { describeWalletError } from '@/lib/blockchain/wallet-error';

// -----------------------------------------------------------------------------
// Automatic buying and rebalancing of one Bag, inside limits the investor sets
// and signs (docs/AUTOMATION.md). The money stays in the wallet between runs.
// Renders nothing unless the deployment has the contracts for this network.
// -----------------------------------------------------------------------------

type PlanView = Awaited<ReturnType<typeof planView>>;
type DcaView = Extract<PlanView, { kind: 'DCA' }>;
type RebalanceView = Extract<PlanView, { kind: 'REBALANCE' }>;
type Kind = PlanView['kind'];
type Leftover = NonNullable<PlanView['approvals']>[number];
interface Listing {
  available: { dca: boolean; rebalance: boolean; chainId: number | null; symbol: string | null };
  plans: PlanView[];
}

const STATE: Record<string, string> = {
  SCHEDULED: 'Starts at the next check',
  DUE: 'Buying at the next check',
  DONE_THIS_WINDOW: 'Bought. Waiting for the next date',
  PENDING_TX: 'Transaction on its way',
  WAITING_PRICE: 'Waiting: the price is outside your limit',
  FUNDING_SHORTAGE: 'Waiting: not enough balance or approval in your wallet',
  NO_ROUTE: 'Waiting: no pool can take this trade now',
  GAS_SHORTAGE: 'Waiting: BAG’s bot is out of gas',
  GAS_TOO_EXPENSIVE: 'Waiting: the network fee is too high',
  SIMULATION_REVERTED: 'Paused: the contract refused this run. If the Bag has a new version, stop this plan and set it up again',
  RPC_ERROR: 'The network could not be read. Trying again',
  ON_TARGET: 'On target. Nothing to do',
  NOT_WORTH_IT: 'Waiting: a rebalance would cost more than it is worth',
  PRICE_UNAVAILABLE: 'Waiting for a price',
  ALLOWANCE: 'Paused: a token approval is missing',
  COOLDOWN: 'Rebalanced. Waiting before the next one',
  SENT: 'Rebalanced. Being recorded',
  BOOKING: 'Rebalanced. Being recorded',
  BUSY: 'Waiting for another transaction to finish',
  READY: 'Rebalancing at the next check',
  EXTRA_TOKENS: 'Paused: your wallet holds more of these tokens than this position. Stop this plan and set it up again',
  MISSING_TOKENS: 'Paused: part of this position is not in your wallet, for example because it is earning in Aave',
  FAILED: 'The last try did not go through. Trying again',
  COMPLETED: 'Finished',
  EXPIRED: 'Ended',
  REVOKED: 'Ended by you',
  STOPPED: 'Stopped by you',
};

const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const money = (v: string, symbol = '') => `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}${symbol ? ` ${symbol}` : ''}`;
const pct = (bps: number) => `${bps / 100}%`;

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: toBigJson(body ?? {}) });
  const text = await res.text();
  let json: { error?: string } = {};
  try {
    json = fromBigJson(text);
  } catch {
    // Not JSON: the status below says enough.
  }
  if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status}).`);
  return json as T;
}

export interface AutomationState {
  /** Automatic buying can be set up on this network. */
  canBuy: boolean;
  /** The user has a plan running for this Bag. */
  active: boolean;
}

/** With `planId` it manages that one plan, also when the Bag has a newer one, and offers no new setup. */
export function AutomationPanel({ bagId, planId, refreshKey, onState }: { bagId: string; planId?: string; refreshKey?: string | number; onState?: (state: AutomationState) => void }) {
  const { authUser } = useWallet();
  const [data, setData] = useState<Listing | null>(null);
  const url = `/api/bags/${encodeURIComponent(bagId)}/automation`;

  const load = useCallback(() => {
    fetch(url, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : null))
      .then((t) => t && setData(fromBigJson<Listing>(t)))
      .catch(() => undefined);
  }, [url]);
  useEffect(() => load(), [load, refreshKey, authUser]);
  const canBuy = !!data?.available.dca && !!authUser;
  const active = !!authUser && !!data?.plans.some((p) => p.active);
  useEffect(() => onState?.({ canBuy, active }), [onState, canBuy, active]);

  if (!data || !authUser || (!data.available.dca && !data.available.rebalance)) return null;
  const only = planId ? data.plans.find((p) => p.id === planId) : undefined;
  if (planId && !only) return null;
  const shared = { url, wallet: authUser.walletAddress, chainId: data.available.chainId!, symbol: data.available.symbol ?? '', onChange: load };
  return (
    <div className="space-y-6" data-testid="automation-panel">
      {only && <Automation {...shared} key={only.id} kind={only.kind} plans={[only]} fixed />}
      {!only && data.available.dca && <Automation {...shared} kind="DCA" plans={data.plans.filter((p) => p.kind === 'DCA')} />}
      {!only && data.available.rebalance && <Automation {...shared} kind="REBALANCE" plans={data.plans.filter((p) => p.kind === 'REBALANCE')} />}
    </div>
  );
}

interface Shared {
  url: string;
  wallet: string;
  chainId: number;
  symbol: string;
  onChange: () => void;
}

function Automation({ kind, plans, fixed, ...s }: Shared & { kind: Kind; plans: PlanView[]; fixed?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [prepared, setPrepared] = useState<PreparedPlan | null>(null);
  const plan = plans.find((p) => p.active) ?? plans[0];

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(describeWalletError(e).message);
    } finally {
      setBusy(null);
      s.onChange();
    }
  };

  const prepare = (limits: unknown) => run('Preparing your terms…', async () => setPrepared(await call<PreparedPlan>(`${s.url}/prepare`, { kind, limits })));

  const signAndStart = (p: PreparedPlan) =>
    run('Check your wallet…', async () => {
      const client = await getBrowserWalletClientForChain(s.wallet, s.chainId);
      const signature = await client.signTypedData({ account: s.wallet as `0x${string}`, ...p.typedData } as unknown as Parameters<typeof client.signTypedData>[0]);
      // Approvals come after the signature: a plan that was not signed leaves no approval behind.
      for (const [i, a] of p.approvals.entries()) {
        setBusy(`Approve ${a.symbol} in your wallet (${i + 1} of ${p.approvals.length})…`);
        await ensureErc20AllowanceOnChain(s.wallet, s.chainId, a.token, a.spender, a.amountRaw.toString());
      }
      setBusy('Starting…');
      await call(s.url, { kind, authorization: p.authorization, signature });
      setPrepared(null);
      setOpen(false);
    });

  const stop = (id: string) =>
    run('Stopping…', async () => {
      const { revoke, approvals } = await call<{ revoke: { to: string; data: string; value: string; chainId: number }; approvals: Leftover[] | null }>(`${s.url}/${id}/stop`);
      s.onChange();
      // From here each line of the card stands on its own: a request the user turns down stays there with its button.
      setBusy('BAG’s bot has stopped. Confirm in your wallet to end the permission you signed…');
      await sendAndConfirmTransaction(s.wallet, revoke);
      s.onChange();
      await takeBack(approvals ?? []);
    });

  const takeBack = async (approvals: Leftover[]) => {
    for (const [i, a] of approvals.entries()) {
      setBusy(`Confirm in your wallet to take back the ${a.symbol} approval (${i + 1} of ${approvals.length})…`);
      await lowerErc20AllowanceOnChain(s.wallet, s.chainId, a.token, a.spender, a.keepRaw);
      s.onChange();
    }
  };

  const runNow = (id: string) =>
    run('Preparing the transaction…', async () => {
      const { transaction } = await call<{ transaction: { to: string; data: string; value: string; chainId: number } }>(`${s.url}/${id}/run`);
      setBusy('Confirm in your wallet…');
      await sendComposerTransaction(s.wallet, transaction);
    });

  const Icon = kind === 'DCA' ? CalendarClock : Scale;
  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-6">
      <h3 className="text-lg font-bold text-white mb-1 flex items-center gap-2">
        <Icon size={18} /> {kind === 'DCA' ? 'Automatic buying' : 'Automatic rebalancing'}
      </h3>
      <p className="text-sm text-white/60 mb-4">
        {kind === 'DCA'
          ? 'Buys this Bag on a schedule, or only when it gets cheaper. Your money stays in your wallet until each purchase, and never more than the budget you sign can be spent.'
          : 'Brings your position back to the target weights when it has drifted, only when the correction is worth its cost, and only within the limits you sign.'}
      </p>
      {plan && <PlanCard plan={plan} busy={!!busy} onStop={() => stop(plan.id)} onRun={() => runNow(plan.id)} onTakeBack={(a) => run('Check your wallet…', () => takeBack(a))} />}
      {plan?.active && plan.kind === 'DCA' && <PlanYield key={plan.id} url={`${s.url}/${plan.id}/yield`} wallet={s.wallet} chainId={s.chainId} />}
      {!plan?.active && !fixed &&
        (prepared ? (
          <Review prepared={prepared} symbol={s.symbol} busy={!!busy} onBack={() => setPrepared(null)} onSign={() => signAndStart(prepared)} />
        ) : open ? (
          kind === 'DCA' ? <DcaForm symbol={s.symbol} busy={!!busy} onSubmit={prepare} /> : <RebalanceForm busy={!!busy} onSubmit={prepare} />
        ) : (
          <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => setOpen(true)}>
            Set up
          </button>
        ))}
      {busy && (
        <p role="status" className="mt-3 text-sm text-white/60 inline-flex items-center gap-2">
          <Loader2 size={14} className="spin" /> {busy}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-400 flex items-center gap-1">
          <AlertTriangle size={14} /> {error}
        </p>
      )}
    </div>
  );
}

/** A plan that waits for a price says how far away it is. */
export function stateText(plan: PlanView): string {
  if (plan.kind === 'DCA' && plan.terms.dropBps !== null) {
    if (plan.state === 'WAITING_PRICE') return plan.detail?.startsWith('the basket') ? `Waiting: ${plan.detail}` : 'Waiting: one of the assets costs too much';
    if (plan.state === 'DONE_THIS_WINDOW') return 'Bought. Watching the price again after the wait you set';
    if (plan.state === 'DUE' || plan.state === 'SCHEDULED') return 'The price is looked at at the next check';
  }
  return STATE[plan.state] ?? plan.state;
}

function PlanCard({ plan, busy, onStop, onRun, onTakeBack }: { plan: PlanView; busy: boolean; onStop: () => void; onRun: () => void; onTakeBack: (a: Leftover[]) => void }) {
  return (
    <div className="text-sm mb-4">
      <p className="text-white/90 mb-2" data-testid="automation-state">{stateText(plan)}</p>
      {plan.kind === 'DCA' ? <DcaProgress plan={plan} /> : <RebalanceProgress plan={plan} />}
      {plan.active && (
        <div className="flex flex-wrap gap-2 mt-3">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onStop}>Stop</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRun} title="Sends the run that is due from your own wallet, without BAG’s bot">
            Run it myself now
          </button>
        </div>
      )}
      {!plan.active && <Permissions plan={plan} busy={busy} onRevoke={onStop} onTakeBack={onTakeBack} />}
    </div>
  );
}

function Line({ done, title, children }: { done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      {done ? <Check size={16} className="text-green-400 mt-0.5 shrink-0" aria-label="Done" /> : <AlertTriangle size={16} className="text-amber-400 mt-0.5 shrink-0" aria-label="Open" />}
      <div><p className="text-white/90">{title}</p>{children}</div>
    </li>
  );
}

/** After a plan has ended: the signed permission and the token approvals are two things, each shown as the chain has it. */
function Permissions({ plan, busy, onRevoke, onTakeBack }: { plan: PlanView; busy: boolean; onRevoke: () => void; onTakeBack: (a: Leftover[]) => void }) {
  const stopped = plan.state === 'STOPPED';
  const { revoked, approvals } = plan;
  if (!stopped && approvals?.length === 0) return null;
  return (
    <ul className="mt-3 space-y-3 text-white/60" data-testid="plan-permissions">
      {stopped && (
        <Line done={revoked === true} title="The permission you signed">
          {revoked === true && <p>Ended on-chain. Nobody can use it any more.</p>}
          {revoked === null && <p>Could not be checked just now. BAG’s bot no longer uses it.</p>}
          {revoked === false && (
            <>
              <p className="mb-2">BAG’s bot no longer uses it, but it stays valid on-chain until it runs out or you end it.</p>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRevoke}>End it on-chain</button>
            </>
          )}
        </Line>
      )}
      <Line done={approvals?.length === 0} title="Token approvals">
        {approvals === null && <p>Could not be checked just now.</p>}
        {approvals?.length === 0 && <p>Nothing left over from this plan.</p>}
        {!!approvals?.length && (
          <>
            <ul className="mb-2">
              {approvals.map((a) => (
                <li key={a.token + a.spender}>
                  {money(a.left, a.symbol)} still approved to the contract{a.keepRaw > BigInt(0) && `; your other plans need ${money(a.keep, a.symbol)}`}
                </li>
              ))}
            </ul>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onTakeBack(approvals)}>Take back</button>
          </>
        )}
      </Line>
    </ul>
  );
}

function DcaProgress({ plan }: { plan: DcaView }) {
  const t = plan.terms;
  return (
    <ul className="space-y-1 text-white/60">
      <li>{money(t.perRun, t.symbol)} per purchase, {plan.runs} of {t.runs} done, {money(plan.spent, t.symbol)} of {money(t.total, t.symbol)} spent</li>
      {plan.active && plan.nextAt !== null && plan.nextAt * 1000 > Date.now() && <li>{t.dropBps === null ? 'Next purchase' : 'Next purchase possible from'}: {day(plan.nextAt)}</li>}
      {t.dropBps !== null && <li>Buys when what cost {money(t.perRun, t.symbol)} at the start costs {money(t.targetCost!, t.symbol)} or less ({pct(t.dropBps)} cheaper)</li>}
      <li>Ends {day(t.expiresAt)}</li>
      {plan.missed.length > 0 && (
        <li>
          Skipped: {plan.missed.map((m) => `${day(m.at)} (${MISSED[m.reason] ?? 'not run'})`).join(', ')}. Skipped purchases are not made up; the money stayed in your wallet.
        </li>
      )}
    </ul>
  );
}
const MISSED: Record<string, string> = {
  WAITING_PRICE: 'price outside your limit',
  FUNDING_SHORTAGE: 'not enough balance',
  NO_ROUTE: 'no route',
  GAS_SHORTAGE: 'bot out of gas',
  GAS_TOO_EXPENSIVE: 'network fee too high',
  NOT_OBSERVED: 'bot not running',
};

function RebalanceProgress({ plan }: { plan: RebalanceView }) {
  const t = plan.terms;
  return (
    <ul className="space-y-1 text-white/60">
      <li>Starts at {pct(t.minDriftBps)} drift, costs at most {pct(t.maxCostBps)} of what it corrects</li>
      <li>{plan.runs} done{plan.movedUsd !== null ? `, $${money(plan.movedUsd)} of $${money(t.maxTotalUsd)} moved` : ''}, at most ${money(t.maxPerRunUsd)} each time</li>
      <li>Ends {day(t.expiresAt)}</li>
    </ul>
  );
}

function Field({ label, value, onChange, suffix, min, max, step }: { label: string; value: string; onChange: (v: string) => void; suffix?: string; min?: number; max?: number; step?: number }) {
  return (
    <label className="block text-sm text-white/60">
      {label}
      <span className="flex items-center gap-2 rounded-lg border border-white/10 px-3 py-2 mt-1">
        <input type="number" inputMode="decimal" value={value} min={min} max={max} step={step ?? 'any'} onChange={(e) => onChange(e.target.value)} className="w-full bg-transparent text-white" />
        {suffix && <span className="text-white/50">{suffix}</span>}
      </span>
    </label>
  );
}

/** Buy on a calendar, or wait for a price. */
function Modes({ value, onChange }: { value: 'TIME' | 'PRICE'; onChange: (v: 'TIME' | 'PRICE') => void }) {
  const options = [
    { id: 'TIME', title: 'By time', text: 'Buys on fixed dates, whatever the price, up to a limit' },
    { id: 'PRICE', title: 'By price', text: 'Buys only when the Bag has become cheaper' },
  ] as const;
  return (
    <fieldset className="grid sm:grid-cols-2 gap-3">
      <legend className="sr-only">When to buy</legend>
      {options.map((o) => (
        <label key={o.id} className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm cursor-pointer ${value === o.id ? 'border-white/40 bg-white/5' : 'border-white/10'}`}>
          <input type="radio" name="buy-mode" className="mt-1" checked={value === o.id} onChange={() => onChange(o.id)} />
          <span><span className="block text-white">{o.title}</span><span className="text-white/60">{o.text}</span></span>
        </label>
      ))}
    </fieldset>
  );
}

function DcaForm({ symbol, busy, onSubmit }: { symbol: string; busy: boolean; onSubmit: (limits: unknown) => void }) {
  const [amountPerRun, setAmount] = useState('50');
  const [runs, setRuns] = useState('12');
  const [period, setPeriod] = useState('WEEKLY');
  const [limit, setLimit] = useState('20');
  const [mode, setMode] = useState<'TIME' | 'PRICE'>('TIME');
  const [drop, setDrop] = useState('10');
  const [days, setDays] = useState('90');
  const byPrice = mode === 'PRICE';
  const every = byPrice ? 'Per' : 'Every';
  const total = Number(amountPerRun) * Number(runs);
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSubmit({ amountPerRun, runs: Number(runs), period, ...(byPrice ? { priceDropPercent: Number(drop), days: Number(days) } : { priceLimitPercent: Number(limit) }) }); }}>
      <Modes value={mode} onChange={setMode} />
      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="Each purchase" value={amountPerRun} onChange={setAmount} suffix={symbol} min={1} />
        {byPrice && <Field label="Buy when the Bag is cheaper than now by" value={drop} onChange={setDrop} suffix="%" min={1} max={90} />}
        <label className="block text-sm text-white/60">
          {byPrice ? 'At most one purchase' : 'How often'}
          <select className="w-full bg-transparent text-white rounded-lg border border-white/10 px-3 py-2 mt-1" value={period} onChange={(e) => setPeriod(e.target.value)}>
            <option value="DAILY">{every} day</option>
            <option value="WEEKLY">{every} week</option>
            <option value="BIWEEKLY">{every} two weeks</option>
            <option value="MONTHLY">{every} 30 days</option>
          </select>
        </label>
        <Field label="Number of purchases" value={runs} onChange={setRuns} min={1} step={1} />
        {byPrice
          ? <Field label="Wait for the price for" value={days} onChange={setDays} suffix="days" min={1} max={366} step={1} />
          : <Field label="Skip when an asset costs more than today by" value={limit} onChange={setLimit} suffix="%" min={1} max={100} />}
      </div>
      <p className="text-sm text-white/60">In total at most {Number.isFinite(total) ? money(String(total), symbol) : '—'}.</p>
      <button type="submit" className="btn btn-primary" disabled={busy}>Review</button>
    </form>
  );
}

function RebalanceForm({ busy, onSubmit }: { busy: boolean; onSubmit: (limits: unknown) => void }) {
  const [perRun, setPerRun] = useState('250');
  const [total, setTotal] = useState('1000');
  const [days, setDays] = useState('90');
  const [drift, setDrift] = useState('5');
  const [cost, setCost] = useState('1');
  const [cooldown, setCooldown] = useState('24');
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSubmit({ maxPerRunUsd: perRun, maxTotalUsd: total, days: Number(days), minDriftPercent: Number(drift), maxCostPercent: Number(cost), cooldownHours: Number(cooldown) }); }}>
      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="Move at most, each time" value={perRun} onChange={setPerRun} suffix="USD" min={1} />
        <Field label="Move at most, in total" value={total} onChange={setTotal} suffix="USD" min={1} />
        <Field label="For" value={days} onChange={setDays} suffix="days" min={1} max={366} step={1} />
        <Field label="Start when an asset is off target by" value={drift} onChange={setDrift} suffix="%" min={1} max={50} />
        <Field label="Cost at most, of the value put back in place" value={cost} onChange={setCost} suffix="%" min={0.1} max={10} />
        <Field label="Wait between rebalances" value={cooldown} onChange={setCooldown} suffix="hours" min={1} step={1} />
      </div>
      <button type="submit" className="btn btn-primary" disabled={busy}>Review</button>
    </form>
  );
}

interface DcaSummaryView { perRun: string; total: string; symbol: string; runs: number; startsAt: number; expiresAt: number; periodSeconds: number; dropBps: number | null; targetCost: string | null; assets: { symbol: string; weightBps: number; amount: string; maxPrice: string; oracle: boolean }[] }
type RebalanceSummaryView = RebalanceView['terms'] & { positionUsd: string | null; driftBps: number | null };

function Review({ prepared, symbol, busy, onBack, onSign }: { prepared: PreparedPlan; symbol: string; busy: boolean; onBack: () => void; onSign: () => void }) {
  return (
    <div className="text-sm text-white/70 space-y-2" data-testid="automation-review">
      <p className="text-white font-medium">What you sign</p>
      {prepared.kind === 'DCA' ? <DcaReview v={prepared.summary as unknown as DcaSummaryView} /> : <RebalanceReview v={prepared.summary as unknown as RebalanceSummaryView} />}
      <ul className="list-disc pl-5 space-y-1">
        <li>You approve {prepared.kind === 'DCA' ? `exactly the budget still open (${symbol})` : 'a bounded amount of each token'}, never an unlimited amount.</li>
        <li>Only BAG’s bot or you can trigger a run, and the contract refuses anything outside these limits. Bought tokens can only go to your wallet.</li>
        <li>BAG takes no fee and pays the network fee of each run. Pool fees are part of the price. Approving and stopping cost you a small network fee.</li>
        <li>If BAG’s bot stops, nothing is traded. You can stop at any time; stopping also offers to take these approvals back.</li>
        <li>These contracts have not been audited by an outside firm.</li>
      </ul>
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={onSign}>Sign and start</button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onBack}>Change</button>
      </div>
    </div>
  );
}

function DcaReview({ v }: { v: DcaSummaryView }) {
  const ceilings = v.assets.map((a) => `${a.symbol} ${money(a.maxPrice, v.symbol)}`).join(', ');
  if (v.dropBps !== null) {
    return (
      <ul className="list-disc pl-5 space-y-1">
        <li>Buys {money(v.perRun, v.symbol)} of this Bag when what {money(v.perRun, v.symbol)} buys now costs {money(v.targetCost!, v.symbol)} or less ({pct(v.dropBps)} cheaper, pool fees included).</li>
        <li>At most {v.runs} purchases, at least {v.periodSeconds / 86_400} day(s) apart, {money(v.total, v.symbol)} in total, until {day(v.expiresAt)}. If the price is not reached, nothing is bought.</li>
        <li>The price is looked at about every 15 minutes, so a shorter dip can be missed. The contract checks the price again on what was really bought.</li>
        <li>Whatever the Bag costs, no asset is bought above {ceilings}.</li>
      </ul>
    );
  }
  return (
    <ul className="list-disc pl-5 space-y-1">
      <li>{money(v.perRun, v.symbol)} per purchase, {v.runs} purchases, {money(v.total, v.symbol)} in total, until {day(v.expiresAt)}. The first one runs within about 15 minutes.</li>
      <li>
        A purchase is skipped when any asset costs more than your limit: {ceilings}.
        {v.assets.every((a) => a.oracle) && ' Each purchase is also checked against Chainlink prices.'}
      </li>
      <li>A skipped purchase is not made up later.</li>
    </ul>
  );
}

function RebalanceReview({ v }: { v: RebalanceSummaryView }) {
  return (
    <ul className="list-disc pl-5 space-y-1">
      {v.positionUsd !== null && v.driftBps !== null && <li>Your position now: ${money(v.positionUsd)}, at most {pct(v.driftBps)} off target.</li>}
      <li>Runs when an asset is {pct(v.minDriftBps)} or more off target, moves at most ${money(v.maxPerRunUsd)} each time and ${money(v.maxTotalUsd)} in total, until {day(v.expiresAt)}.</li>
      <li>Refused by the contract when it would lose more than {pct(v.maxCostBps)} of the value it puts back in place. This compares cost with the correction; it does not predict profit.</li>
      <li>Tokens your wallet holds today outside this position are left alone. If more of them arrive, the plan pauses until you set it up again.</li>
    </ul>
  );
}
