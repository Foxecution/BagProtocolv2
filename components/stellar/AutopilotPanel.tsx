'use client';

import { useState, type ReactNode } from 'react';
import { CalendarClock, Scale } from 'lucide-react';
import { defaultRebalanceTerms, parseUnits, type DcaTerms, type RebalanceTerms } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH, stellarSymbol } from '@/lib/config/stellar';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { DAY, MAX_DAYS, asInput, autopilot, day, driftOf, every, isRunning, partOfBag, pct, withReason } from '@/lib/stellar/plans';
import { usePlanActions } from '@/lib/stellar/use-plan-actions';
import { useStellarPlans, type PlanRow } from '@/lib/stellar/use-plans';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { ActionNote } from './ActionNote';
import { PlanCard } from './PlanCard';

// Automatic buying and rebalancing of one Bag on Stellar, inside limits the owner signs. Same promises and words as the
// EVM panel (components/bags/AutomationPanel.tsx); the plans are read from and written to the contract directly.

const cash = STELLAR_CASH;
const bps = (percent: string) => Math.round(Number(percent) * 100);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const span = (seconds: number) => (seconds === DAY ? 'a day' : `${seconds / DAY} days`);

type Balances = ReadonlyMap<string, bigint | null>;
interface Props {
  bag: StellarBagRecord;
  balances: Balances;
  onTraded: () => Promise<void>;
}

export function AutopilotPanel({ bag, balances, onTraded }: Props) {
  const { signer } = useStellarWallet();
  const { rows, error, refresh } = useStellarPlans(signer?.address);
  if (!signer) return null;
  const mine = rows?.filter((r) => r.plan.terms.bagId === bag.id);
  const onChanged = async () => {
    await Promise.all([refresh(), onTraded()]);
  };
  const shared = { bag, balances, onChanged };
  return (
    <section className="bag-work" aria-label="Put your money to work" style={{ marginTop: 32 }}>
      <div className="bag-section-head">
        <h2>Put your money to work</h2>
        <p>Optional. You can stop everything here at any time.</p>
      </div>
      {error && (
        <p role="alert" className="pf-note pf-down">
          Your plans could not be read: {error} <button type="button" className="pf-link" onClick={() => void refresh()}>Retry</button>
        </p>
      )}
      {!mine && !error && <p className="pf-note">Reading your plans…</p>}
      {mine && (
        <div className="stellar-plans">
          <Automation kind="dca" rows={mine.filter((r) => r.plan.kind === 'dca')} {...shared} />
          <Automation kind="rebalance" rows={mine.filter((r) => r.plan.kind === 'rebalance')} {...shared} />
        </div>
      )}
    </section>
  );
}

interface Draft {
  terms: DcaTerms | RebalanceTerms;
  review: string[];
}

function Automation({ kind, rows, bag, balances, onChanged }: { kind: 'dca' | 'rebalance'; rows: PlanRow[]; bag: StellarBagRecord; balances: Balances; onChanged: () => Promise<void> }) {
  const { status, busy, run, signer, stop, runNow } = usePlanActions(onChanged);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const isDca = kind === 'dca';
  const running = rows.filter((r) => isRunning(r.plan, nowSeconds()));
  // One plan at a time here. The last one that ended is shown until the next starts.
  const shown = running.length ? running : rows.slice(0, 1);
  const held = bag.assets.map((a) => balances.get(a.token));
  const holdsAll = held.every((b) => b != null);
  const holdsSome = bag.assets.some((a, i) => a.token !== cash.address && (held[i] ?? 0n) > 0n);

  const prepare = (make: () => Promise<Draft>) =>
    run('Preparing your terms…', async () => {
      setDraft(await withReason(make()));
      return { message: 'Check the terms below, then sign.' };
    });

  const start = ({ terms }: Draft) =>
    signer &&
    run('Confirm the plan in your wallet…', async () => {
      const { hash } = await withReason('oracle' in terms ? autopilot.createRebalance(terms, signer) : autopilot.createDca(terms, signer));
      setDraft(null);
      setOpen(false);
      await onChanged();
      return { message: 'Your plan is running.', hash };
    });

  const Icon = isDca ? CalendarClock : Scale;
  return (
    <div className="create3-card" data-testid={`automation-${kind}`}>
      <div className="create3-card-head">
        <h3><Icon size={17} aria-hidden="true" /> {isDca ? 'Automatic buying' : 'Automatic rebalancing'}</h3>
      </div>
      <p className="pf-note" style={{ marginTop: 0 }}>
        {isDca
          ? 'Buys this bag on a schedule, or only when it gets cheaper. Your money stays in your wallet until each purchase.'
          : 'Brings your position back to the target weights when it has drifted, only when the correction is worth its cost.'}
      </p>
      {shown.map((row) => (
        <PlanCard key={row.plan.id} row={row} busy={busy} onStop={() => void stop(row.plan)} onRun={() => void runNow(row.plan)} />
      ))}
      {running.length === 0 &&
        (draft ? (
          <div data-testid="plan-review">
            <p className="stellar-plan-title">What you sign</p>
            <ul className="stellar-terms">
              {draft.review.map((line) => <li key={line}>{line}</li>)}
              <li>Only BAG’s bot or you can start a run, and the contract refuses anything outside these limits. What is bought can only go to your wallet.</li>
              <li>If BAG’s bot does not run, nothing is traded, and you can run the plan yourself here. Missed runs are not made up.</li>
              <li>BAG takes no fee. Pool fees are part of the price. The contract has not been audited.</li>
            </ul>
            <div className="swap-actions">
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void start(draft)}>Sign and start</button>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDraft(null)}>Change</button>
            </div>
          </div>
        ) : null)}
      {/* Kept while the terms are reviewed, so that Change brings back what was typed. */}
      {running.length === 0 && open && (
        <div hidden={!!draft}>
          {isDca ? <DcaForm bag={bag} busy={busy} onReady={prepare} /> : holdsAll ? <RebalanceForm bag={bag} balances={held as bigint[]} busy={busy} onReady={prepare} /> : <p className="pf-note">Reading your balances…</p>}
        </div>
      )}
      {running.length === 0 && !open && (
        <button type="button" className="btn btn-primary" disabled={busy || (!isDca && !holdsSome)} onClick={() => setOpen(true)}>Set up</button>
      )}
      {!isDca && running.length === 0 && holdsAll && !holdsSome && <p className="pf-note">Buy this bag first: there is nothing to rebalance yet.</p>}
      <ActionNote status={status} />
    </div>
  );
}

function Field({ label, value, onChange, suffix, ...limits }: { label: ReactNode; value: string; onChange: (v: string) => void; suffix?: string; min?: number; max?: number; step?: number }) {
  return (
    <label className="stellar-field">
      {label}
      <span>
        <input type="number" inputMode="decimal" required value={value} step="any" {...limits} onChange={(e) => onChange(e.target.value)} />
        {suffix}
      </span>
    </label>
  );
}

const PERIODS = [1, 7, 14, 30];

function DcaForm({ bag, busy, onReady }: { bag: StellarBagRecord; busy: boolean; onReady: (make: () => Promise<Draft>) => void }) {
  const [byPrice, setByPrice] = useState(false);
  const [amount, setAmount] = useState('50');
  const [runs, setRuns] = useState('12');
  const [period, setPeriod] = useState(7);
  const [limit, setLimit] = useState('20');
  const [drop, setDrop] = useState('10');
  const [days, setDays] = useState('90');
  const count = Number(runs);
  const lasts = byPrice ? Number(days) : count * period;

  const make = async (): Promise<Draft> => {
    const perRun = parseUnits(amount);
    const terms = await autopilot.prepareDca({
      bagId: bag.id,
      tokenIn: cash.address,
      amount: perRun,
      runs: count,
      period: period * DAY,
      keeper: STELLAR.autopilot.keeper,
      ...(byPrice ? { dropBps: bps(drop), expiresAt: nowSeconds() + Number(days) * DAY } : { maxAboveBps: bps(limit) }),
    });
    const total = `${showUnits(perRun * BigInt(count), 2)} ${cash.symbol}`;
    const each = `${showUnits(perRun, 2)} ${cash.symbol}`;
    const ceiling = `more than ${pct(terms.maxAboveBps)} above today’s price`;
    return {
      terms,
      review: byPrice
        ? [
            `Buys ${each} of this bag, only when it is at least ${pct(terms.dropBps)} cheaper than now, pool fees included.`,
            `At most ${count} purchases, at least ${span(terms.period)} apart, ${total} in total, until ${day(terms.expiresAt)}. If the price is not reached, nothing is bought.`,
            `No asset is bought at ${ceiling}, whatever the bag costs.`,
            'A short dip between two checks of the bot can be missed.',
          ]
        : [
            `Buys ${each} of this bag every ${every(terms.period)}, ${count} times, ${total} in total, until ${day(terms.expiresAt)}. The first purchase can come right away.`,
            `A purchase is refused when any asset costs ${ceiling}.`,
          ],
    };
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); onReady(make); }}>
      <div className="swap-modes" role="group" aria-label="When to buy" style={{ marginBottom: 14 }}>
        {[false, true].map((mode) => (
          <button key={String(mode)} type="button" aria-pressed={byPrice === mode} className={byPrice === mode ? 'swap-mode-tab active' : 'swap-mode-tab'} onClick={() => setByPrice(mode)}>
            {mode ? 'By price' : 'By time'}
          </button>
        ))}
      </div>
      <div className="stellar-fields">
        <Field label="Each purchase" value={amount} onChange={setAmount} suffix={cash.symbol} min={0.01} />
        <label className="stellar-field">
          {byPrice ? 'At most one purchase' : 'How often'}
          <select value={period} onChange={(e) => setPeriod(Number(e.target.value))}>
            {PERIODS.map((p) => <option key={p} value={p}>{byPrice ? 'Per' : 'Every'} {every(p * DAY)}</option>)}
          </select>
        </label>
        <Field label="Number of purchases" value={runs} onChange={setRuns} min={1} max={MAX_DAYS} step={1} />
        {byPrice ? (
          <>
            <Field label="Buy when the bag is cheaper than now by" value={drop} onChange={setDrop} suffix="%" min={1} max={90} />
            <Field label="Wait for the price for" value={days} onChange={setDays} suffix="days" min={1} max={MAX_DAYS} step={1} />
          </>
        ) : (
          <Field label="Skip when an asset costs more than today by" value={limit} onChange={setLimit} suffix="%" min={1} max={100} />
        )}
      </div>
      {lasts > MAX_DAYS && <p role="alert" className="pf-note pf-down">This would take {lasts} days. A plan on Stellar can last at most {MAX_DAYS}: buy fewer times or more often.</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || !(lasts > 0) || lasts > MAX_DAYS}>Review</button>
    </form>
  );
}

function RebalanceForm({ bag, balances, busy, onReady }: { bag: StellarBagRecord; balances: bigint[]; busy: boolean; onReady: (make: () => Promise<Draft>) => void }) {
  /** Typed by the user; an asset not typed uses the suggestion worked out on Review. */
  const [parts, setParts] = useState<Record<number, string>>({});
  const [perRun, setPerRun] = useState('250');
  const [days, setDays] = useState('90');
  const [drift, setDrift] = useState('5');
  const [cost, setCost] = useState('2');
  const [wait, setWait] = useState('7');
  const weights = bag.assets.map((a) => a.weightBps);
  const cashAt = bag.assets.findIndex((a) => a.token === cash.address);

  const make = async (): Promise<Draft> => {
    const valueOf = async (amounts: bigint[]) => {
      const legs = await bagClient.quoteSwaps(bag.assets.map((a, i) => (a.token === cash.address || amounts[i] === 0n ? null : { tokenIn: a.token, tokenOut: cash.address, amountIn: amounts[i] })));
      return amounts.map((amount, i) => (i === cashAt ? amount : (legs[i]?.expectedOut ?? 0n)));
    };
    const typed = balances.map((b, i) => (parts[i] ? parseUnits(parts[i]) : b));
    const over = typed.findIndex((t, i) => t > balances[i]);
    if (over >= 0) throw new Error(`Your wallet holds less ${stellarSymbol(bag.assets[over].token)} than that.`);
    const values = await valueOf(typed);
    // A typed amount is used as it is, also for the dollar.
    const held = cashAt >= 0 && parts[cashAt] ? typed : partOfBag(weights, typed, values, cashAt);
    const heldValues = values.map((v, i) => (i === cashAt ? held[i] : v));
    const off = driftOf(weights, heldValues);
    if (off === null) throw new Error('None of these assets are in your wallet.');
    const terms: RebalanceTerms = {
      ...defaultRebalanceTerms(bag, held, { hub: cash.address, oracle: STELLAR.autopilot.oracle, keeper: STELLAR.autopilot.keeper, maxPerRun: parseUnits(perRun) }),
      reserves: balances.map((b, i) => b - held[i]),
      cooldown: Number(wait) * DAY,
      expiresAt: nowSeconds() + Number(days) * DAY,
      minDriftBps: bps(drift),
      maxCostBps: bps(cost),
    };
    const list = (amounts: bigint[]) => amounts.flatMap((a, i) => (a > 0n ? [`${showUnits(a)} ${stellarSymbol(bag.assets[i].token)}`] : [])).join(', ');
    const left = list(terms.reserves);
    return {
      terms,
      review: [
        `Counts ${list(held)} in your wallet as this bag, worth about ${showUnits(heldValues.reduce((a, b) => a + b, 0n), 2)} ${cash.symbol} and at most ${pct(off)} off target now.`,
        ...(left ? [`Leaves ${left} alone.`] : []),
        'Tokens of the same kind that arrive in your wallet later count as this bag too. Stop the plan and set it up again to change that.',
        `Runs when an asset is ${pct(terms.minDriftBps)} or more off target, at least ${span(terms.cooldown)} apart, at most ${terms.maxRuns} times, until ${day(terms.expiresAt)}.`,
        `Moves at most ${showUnits(terms.maxPerRun, 2)} ${cash.symbol} each time, and never sells more in total than the amounts counted above.`,
        `Refused when it would lose more than ${pct(terms.maxCostBps)} of the value it puts back in place. This compares cost with the correction; it does not predict profit.`,
        'Prices come from the test pools themselves, which is safe only for test money.',
      ],
    };
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); onReady(make); }}>
      <div className="stellar-fields">
        <Field label="Move at most, each time" value={perRun} onChange={setPerRun} suffix={cash.symbol} min={1} />
        <Field label="Start when an asset is off target by" value={drift} onChange={setDrift} suffix="%" min={0.1} max={50} />
        <Field label="Cost at most, of the value put back in place" value={cost} onChange={setCost} suffix="%" min={0.1} max={10} />
        <Field label="Wait between rebalances" value={wait} onChange={setWait} suffix="days" min={1} max={MAX_DAYS} step={1} />
        <Field label="For" value={days} onChange={setDays} suffix="days" min={1} max={MAX_DAYS} step={1} />
      </div>
      <details className="stellar-parts">
        <summary>How much of your wallet counts as this bag</summary>
        <p className="pf-note">Leave empty to count all of an asset. For {cash.symbol} that means only what fits the weights.</p>
        <div className="stellar-fields">
          {bag.assets.map((a, i) => (
            <label key={a.token} className="stellar-field">
              {stellarSymbol(a.token)}
              <span>
                <input inputMode="decimal" placeholder={a.token === cash.address ? 'What fits' : asInput(balances[i])} value={parts[i] ?? ''} onChange={(e) => setParts((p) => ({ ...p, [i]: e.target.value.replace(',', '.') }))} />
                of {showUnits(balances[i])}
              </span>
            </label>
          ))}
        </div>
      </details>
      <button type="submit" className="btn btn-primary" disabled={busy}>Review</button>
    </form>
  );
}
