'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { erc20Abi, type Hex } from 'viem';
import { BagComposerPriceImpactError } from '@/lib/bag-composer/errors';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { formatRawAmount, parseDecimalToRaw } from '@/lib/format';
import { AAVE_ARM, bagArm, builtInArms, presetsFor, type Arm, type WeightedArm } from '@/lib/strategy/catalog';
import { loadPositions, savePositions, sendCalls, strategyDeps } from '@/lib/strategy/client';
import { applyKept, applyReceipt, dropEmptied, isEmpty, payToken, type PayWith, type Position } from '@/lib/strategy/ledger';
import { planClose, planOpen, type ClosePlan, type OpenPlan } from '@/lib/strategy/plan';
import { aaveStatus, readHoldings, unrecordedLending, type Holdings } from '@/lib/strategy/reads';
import { useWallet } from '@/lib/wallet-context';
import type { Bag } from '@/types';
import { PositionFigures } from './PositionFigures';
import { WeightBar } from './WeightBar';

// Octopus on Robinhood Chain, Base and Arbitrum (test networks): one payment spread over baskets, Aave and a vault, and
// taken back the same way. Everything is bought and lent by the user's own wallet; there is no strategy contract.
// docs/OCTOPUS.md.

const ZERO = BigInt(0);
/** Kept back for network fees when paying with ETH. */
const GAS_RESERVE = BigInt(20_000_000_000_000);
const ANY_IMPACT = 10_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const percent = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const toBpsInput = (v: string | undefined) => Math.round(Number(v || 0) * 100) || 0;

type Note = { kind: 'busy' | 'good' | 'bad'; text: string; hash?: string };
interface PricedPosition {
  holdings: Holdings;
  /** Null: no pool can price it right now. */
  close: ClosePlan | null;
}

function explain(err: unknown): string {
  const { message, rejected } = describeWalletError(err);
  return rejected ? 'You rejected the request in your wallet.' : message;
}

export function EvmStrategyPanel({ chain }: { chain: BagChain }) {
  const { isConnected, isConnecting, connect, walletAddress } = useWallet();
  const owner = isConnected ? (walletAddress as Hex) : null;
  const network = BAG_CHAINS[chain];
  const deps = useMemo(() => strategyDeps(chain), [chain]);
  const [aave, setAave] = useState<{ apyPercent: number; full: boolean } | null>(null);
  const presets = useMemo(() => presetsFor(chain, aave?.full ? [AAVE_ARM] : []), [chain, aave?.full]);
  const builtIn = useMemo(() => builtInArms(chain), [chain]);

  const [bagArms, setBagArms] = useState<Arm[]>([]);
  const [presetId, setPresetId] = useState<string | null>('octopus');
  const [weights, setWeights] = useState<Record<string, string>>(() => asInputs(presets.find((p) => p.id === 'octopus')!.mix));
  const [pay, setPay] = useState<PayWith>('NATIVE');
  const [amount, setAmount] = useState('0.0001');
  const [balance, setBalance] = useState<bigint | null>(null);
  const [plan, setPlan] = useState<{ key: string; value: OpenPlan } | null>(null);
  const [planError, setPlanError] = useState<{ key: string; text: string; impactBps?: number } | null>(null);
  const [acceptedImpact, setAcceptedImpact] = useState<{ key: string; bps: number } | null>(null);
  const [positions, setPositions] = useState<Position[]>([]);
  const [priced, setPriced] = useState<Record<string, PricedPosition>>({});
  const [found, setFound] = useState<Awaited<ReturnType<typeof unrecordedLending>>>([]);
  const [note, setNote] = useState<Note | null>(null);
  const [round, setRound] = useState(0);
  const busy = note?.kind === 'busy';
  const live = useRef<Position[]>([]);

  const arms = useMemo(() => [...builtIn, ...bagArms], [builtIn, bagArms]);
  const chosen: WeightedArm[] = useMemo(() => arms.map((arm) => ({ arm, weightBps: toBpsInput(weights[arm.id]) })).filter((a) => a.weightBps > 0), [arms, weights]);
  const sum = chosen.reduce((s, a) => s + a.weightBps, 0);
  const money = payToken(chain, pay);
  const parsed = parseDecimalToRaw(amount.trim(), money.decimals);
  const raw = parsed === null ? ZERO : BigInt(parsed);
  const show = (n: bigint, token: { symbol: string; decimals: number }, digits = 6) => `${tiny(n, token.decimals, digits)} ${token.symbol}`;

  // Published Bags are an extra: without the site's database the built-in arms still work.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(`/api/bags?chain=${chain}`, { credentials: 'same-origin' });
      if (!res.ok) return;
      const { bags } = (await res.json()) as { bags: (Bag & { chain?: string })[] };
      const usable = bags.filter((b) => b.composition.length > 0 && (b.chain ?? chain) === chain).flatMap((b) => bagArm(chain, b) ?? []).slice(0, 12);
      const checked = await Promise.all(
        usable.map(async (arm) => {
          if (arm.kind !== 'BASKET') return arm;
          const tokens = await Promise.all(arm.tokens.map(async (t) => ({ ...t, decimals: Number(await deps.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'decimals' })) })));
          return { ...arm, tokens };
        }).map((p) => p.catch(() => null)) // Not a token on this network.
      );
      if (!cancelled) setBagArms(checked.filter((a) => a !== null));
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [chain, deps]);

  useEffect(() => {
    const arm = builtIn.find((a) => a.kind === 'AAVE');
    if (arm?.kind !== 'AAVE') return;
    aaveStatus(deps.client, chain, arm.asset).then((s) => {
      const full = !s.open || s.room === ZERO;
      setAave({ apyPercent: s.apyPercent, full });
      // The chosen strategy moves to the arms that are open; shares typed by hand are left alone.
      if (full) setPresetId((id) => {
        const p = presetsFor(chain, [AAVE_ARM]).find((x) => x.id === id);
        if (p) setWeights(asInputs(p.mix));
        return id;
      });
    }, () => {});
  }, [builtIn, chain, deps]);

  useEffect(() => {
    live.current = owner ? loadPositions(chain, owner) : [];
    setPositions(live.current);
    setPriced({});
    setFound([]);
  }, [chain, owner]);

  const store = useCallback(
    (next: Position[]) => {
      live.current = next;
      setPositions(next);
      return owner ? savePositions(chain, owner, next) : false;
    },
    [chain, owner]
  );

  const price = useCallback(
    async (p: Position): Promise<PricedPosition> => {
      const holdings = await readHoldings(deps.client, owner!, p, live.current);
      const close = await planClose(deps, { position: p, owner: owner!, holdings, armIds: p.arms.map((a) => a.arm.id), shareBps: 10_000, maxImpactBps: ANY_IMPACT }).catch(() => null);
      return { holdings, close };
    },
    [deps, owner]
  );

  // Balances, position values and lending without a record: after every action and when the wallet or payment changes.
  useEffect(() => {
    if (!owner) return setBalance(null);
    let cancelled = false;
    const read = pay === 'NATIVE' ? deps.client.getBalance({ address: owner }) : deps.client.readContract({ address: money.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
    read.then((b) => !cancelled && setBalance(b), () => !cancelled && setBalance(null));
    return () => {
      cancelled = true;
    };
  }, [owner, pay, deps, money.address, round]);

  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    (async () => {
      for (const p of positions.filter((x) => !isEmpty(x))) {
        // The node may answer from before the last transaction, which looks like missing tokens.
        for (let i = 0; i < 4 && !cancelled; i++) {
          const value = await price(p).catch(() => null);
          if (value && !cancelled) setPriced((all) => ({ ...all, [p.id]: value }));
          if (value?.holdings.complete) break;
          await pause(2_000);
        }
      }
      const lending = await unrecordedLending(deps.client, chain, owner, builtIn, live.current).catch(() => []);
      if (!cancelled) setFound(lending);
    })();
    return () => {
      cancelled = true;
    };
  }, [owner, positions, price, round, deps, chain, builtIn]);

  // A plan is only used for exactly what is on screen.
  const inputKey = JSON.stringify([chain, owner, pay, raw.toString(), chosen.map((a) => [a.arm.id, a.weightBps])]);
  const maxImpactBps = acceptedImpact?.key === inputKey ? acceptedImpact.bps : undefined;
  const planKey = `${inputKey}|${maxImpactBps}`;
  const quoteOwner = owner ?? ('0x000000000000000000000000000000000000dEaD' as Hex);
  useEffect(() => {
    if (sum !== 10_000 || raw <= ZERO || busy) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const value = await planOpen(deps, { chain, owner: quoteOwner, pay, amount: raw, arms: chosen, maxImpactBps });
        if (!cancelled) setPlan({ key: planKey, value });
      } catch (err) {
        if (!cancelled) setPlanError({ key: planKey, text: explain(err), impactBps: err instanceof BagComposerPriceImpactError ? err.impactBps : undefined });
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- planKey stands for every input
  }, [planKey, sum, busy, deps, round]);
  const current = plan?.key === planKey ? plan.value : null;
  const problem = planError?.key === planKey && !current ? planError : null;

  const short = balance !== null && raw + (pay === 'NATIVE' ? GAS_RESERVE : ZERO) > balance;
  const blocker = sum !== 10_000 ? 'Shares must total 100%' : raw <= ZERO ? 'Enter an amount' : owner && short ? `Not enough ${money.symbol}` : null;

  /** Runs one wallet action and keeps the record of every confirmed step, even when a later one is refused. */
  const act = async (start: string, work: (say: (text: string) => void) => Promise<{ text: string; hash: string }>) => {
    const say = (text: string) => setNote({ kind: 'busy', text });
    say(start);
    const steps = live.current.reduce((n, p) => n + p.txs.length, 0);
    try {
      const done = await work(say);
      setNote({ kind: 'good', ...done });
    } catch (err) {
      const partly = live.current.reduce((n, p) => n + p.txs.length, 0) > steps;
      setNote({ kind: 'bad', text: `${explain(err)}${partly ? ' The steps confirmed before that are done and shown under your positions.' : ''}` });
    }
    setRound((n) => n + 1);
  };
  const stepText = (label: string, i: number, n: number) => (n === 1 ? `${label} in your wallet…` : `${label}: confirm step ${i} of ${n} in your wallet…`);

  const invest = () =>
    act('Getting a fresh price…', async (say) => {
      const fresh = await planOpen(deps, { chain, owner: owner!, pay, amount: raw, arms: chosen, maxImpactBps });
      const name = presets.find((p) => p.id === presetId)?.name ?? 'My mix';
      const id = `${Date.now()}`;
      const put = (p: Position) => store([p, ...live.current.filter((x) => x.id !== id)]);
      const position = (): Position =>
        live.current.find((x) => x.id === id) ?? { id, chain, name, pay, createdAt: Date.now(), putIn: ZERO, takenOut: ZERO, txs: [], arms: chosen.map(({ arm }) => ({ arm, units: ZERO, tokens: {} })) };
      const hash = await sendCalls(chain, owner!, fresh.calls, {
        onStep: (label, i, n) => say(stepText(label, i, n)),
        onReceipt: (r) => {
          const next = applyReceipt(position(), deps.composer, fresh.flow, r);
          if (!isEmpty(next)) put(next);
        },
      });
      const saved = put(applyKept(position(), fresh.flow, 'OPEN'));
      return { text: `${show(raw, money, 8)} is now in ${chosen.length} ${chosen.length === 1 ? 'place' : 'places'}, all in your own wallet.${saved ? '' : ' This browser blocks storage, so the position disappears from this page when you close it.'}`, hash };
    });

  const takeBack = (p: Position, armIds: string[], options: { shareBps?: number; sell?: boolean } = {}) =>
    act('Finding the best routes back…', async (say) => {
      const holdings = await readHoldings(deps.client, owner!, p, live.current);
      const { sell = true, shareBps = 10_000 } = options;
      const close = await planClose(deps, { position: p, owner: owner!, holdings, armIds, shareBps, sell, maxImpactBps: ANY_IMPACT });
      // A sale is never refused for its cost, so it must not be worse than the value on screen.
      const shown = priced[p.id]?.close?.byArm;
      const seen = shown ? armIds.reduce((s, id) => s + (shown[id] ?? ZERO), ZERO) : ZERO;
      if (sell && shareBps === 10_000 && close.expected * BigInt(100) < seen * BigInt(95)) {
        throw new Error('The price dropped by more than 5% since the value on screen. Nothing was sold. Check the new value and try again.');
      }
      const change = (f: (x: Position) => Position) => store(live.current.map((x) => (x.id === p.id ? f(x) : x)));
      const hash = await sendCalls(chain, owner!, close.calls, {
        onStep: (label, i, n) => say(stepText(label, i, n)),
        onReceipt: (r) => change((x) => applyReceipt(x, deps.composer, close.flow, r)),
      });
      const before = p.takenOut;
      change((x) => dropEmptied(applyKept(x, close.flow, 'CLOSE'), close.emptied));
      const back = (live.current.find((x) => x.id === p.id)?.takenOut ?? before) - before;
      return { text: sell ? `${show(back, payToken(chain, p.pay), 8)} is back in your wallet.` : 'The lent tokens are back in your wallet, unsold.', hash };
    });

  const track = (f: (typeof found)[number]) =>
    store([{ id: `${Date.now()}`, chain, name: `${f.arm.name}, found in your wallet`, pay: 'STABLE', createdAt: Date.now(), putIn: null, takenOut: ZERO, txs: [], arms: [{ arm: f.arm, units: f.units, tokens: {} }] }, ...live.current]);

  const rate = (arm: Arm) => (arm.kind === 'AAVE' ? (aave === null ? 'interest' : aave.full ? 'full right now' : `${aave.apyPercent.toFixed(2)}% a year now`) : 'test interest');

  return (
    <div className="create3-grid">
      <section className="create3-card" aria-label="Strategies">
        <div className="create3-card-head">
          <h2>Strategies</h2>
          <span className={sum === 10_000 ? 'create3-ready ok' : 'create3-ready'}>{sum / 100}%</span>
        </div>
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={p.id === presetId}
            className={p.id === presetId ? 'oct-item active' : 'oct-item'}
            disabled={busy}
            onClick={() => {
              setPresetId(p.id);
              setWeights(asInputs(p.mix));
            }}
          >
            <span className="bcv-title">
              <span className="bcv-name">{p.name}</span>
              <span className="pf-sub">{p.blurb}</span>
            </span>
            <WeightBar parts={builtIn.filter((a) => p.mix[a.id]).map((a) => ({ label: a.name, weightBps: p.mix[a.id] * 100 }))} />
          </button>
        ))}
        <p className="create3-note">Or set your own shares:</p>
        {arms.map((a) => (
          <label key={a.id} className="oct-weight">
            <span>
              {a.name}
              <span className="pf-sub mono" style={{ display: 'block' }}>{a.kind === 'BASKET' ? a.tokens.map((t) => t.symbol).join(', ') : `Lends ${a.asset.symbol}, ${rate(a)}`}</span>
            </span>
            <input
              type="number" min={0} max={100} step={0.01} inputMode="decimal" placeholder="0" className="alloc-num" aria-label={`${a.name}, percent`}
              value={weights[a.id] ?? ''} disabled={busy}
              onChange={(e) => {
                setPresetId(null);
                setWeights((w) => ({ ...w, [a.id]: e.target.value }));
              }}
            />
            <span>%</span>
          </label>
        ))}
      </section>

      <section className="create3-card create3-card-hot" aria-label="Invest">
        <div className="create3-card-head">
          <h2>{presets.find((p) => p.id === presetId)?.name ?? 'My mix'}</h2>
          <div className="swap-money" role="radiogroup" aria-label="Pay with">
            {(['NATIVE', 'STABLE'] as const).map((m) => (
              <button
                key={m} type="button" role="radio" aria-checked={pay === m} className={pay === m ? 'token-pill active' : 'token-pill'} disabled={busy}
                onClick={() => {
                  if (m === pay) return;
                  setPay(m);
                  setAmount(m === 'NATIVE' ? '0.0001' : '1');
                }}
              >
                {payToken(chain, m).symbol}
              </button>
            ))}
          </div>
        </div>
        <div className="swap-box">
          <div className="swap-box-label">
            <span>You pay</span>
            {balance !== null && <span className="mono">Balance {show(balance, money, 4)}</span>}
          </div>
          <div className="swap-amount-row">
            <input className="swap-amount mono" inputMode="decimal" aria-label={`Amount in ${money.symbol}`} value={amount} disabled={busy} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
            <b>{money.symbol}</b>
          </div>
        </div>
        {problem ? (
          <div role="alert">
            <p className="pf-note pf-down">{problem.text}</p>
            {problem.impactBps !== undefined && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAcceptedImpact({ key: inputKey, bps: Math.min(ANY_IMPACT, problem.impactBps! + 100) })}>
                Accept a cost of up to {percent(Math.min(ANY_IMPACT, problem.impactBps + 100))}
              </button>
            )}
          </div>
        ) : current ? (
          <table className="positions-table">
            <thead>
              <tr>
                <th>Goes to</th>
                <th>{money.symbol}</th>
                <th>You get about</th>
              </tr>
            </thead>
            <tbody>
              {current.arms.map((a) => {
                const arm = chosen.find((c) => c.arm.id === a.armId)?.arm;
                return (
                  <tr key={a.armId}>
                    <td>{arm?.name}</td>
                    <td className="mono">{tiny(a.pay, money.decimals, 6)}</td>
                    <td className="mono">
                      {a.expected.map((e) => (
                        <div key={e.token.address}>{show(e.amount, e.token)}</div>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          !blocker && <p className="pf-note">Finding the best routes…</p>
        )}
        {current && current.impactBps > 0 && <p className="pf-note">Highest swap cost: {percent(current.impactBps)}. Everything is refused if a swap lands more than {percent(current.slippageBps)} under its quote.</p>}
        <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || (!!owner && (!current || blocker !== null))} onClick={() => void (owner ? invest() : connect())}>
          {(busy || isConnecting) && <Loader2 size={14} className="animate-spin" />}
          {owner ? (blocker ?? 'Invest') : 'Connect wallet'}
        </button>
        <div role="status" aria-live="polite">
          {note && (
            <p className={`swap-note ${note.kind === 'good' ? 'pf-up' : note.kind === 'bad' ? 'pf-down' : ''}`}>
              {note.text}{' '}
              {note.hash && (
                <a href={`${network.explorerUrl}/tx/${note.hash}`} target="_blank" rel="noreferrer">
                  View transaction →
                </a>
              )}
            </p>
          )}
        </div>
        <p className="create3-note">
          A wallet that can batch asks once, and all of it happens or none. Other wallets ask {current ? `${current.calls.length} times` : 'once per step'}; keep this page open until the last one. {network.name} is a test network: test money only.
        </p>
      </section>

      {owner && (positions.length > 0 || found.length > 0) && (
        <section className="create3-card" aria-label="Your positions">
          <div className="create3-card-head">
            <h2>Your positions</h2>
          </div>
          {positions.map((p) => (
            <PositionCard key={p.id} position={p} priced={priced[p.id]} busy={busy} onTake={(ids, options) => void takeBack(p, ids, options)} onRemove={() => store(live.current.filter((x) => x.id !== p.id))} />
          ))}
          {found.map((f) => (
            <div key={f.arm.id} className="oct-arm">
              <div>
                {f.arm.name}
                <div className="pf-sub mono">{show(f.value, f.arm.asset)} in your wallet without a record here</div>
              </div>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => track(f)}>
                Add
              </button>
            </div>
          ))}
          <p className="create3-note">Worth now is what you would get by selling everything now, so swap fees count as a loss at first. The list is kept in this browser; the tokens are in your wallet either way. Test pools are priced oddly, so profits here mean nothing.</p>
        </section>
      )}
    </div>
  );
}

function PositionCard({
  position: p, priced, busy, onTake, onRemove,
}: {
  position: Position;
  priced: PricedPosition | undefined;
  busy: boolean;
  onTake: (armIds: string[], options?: { shareBps?: number; sell?: boolean }) => void;
  onRemove: () => void;
}) {
  const money = payToken(p.chain, p.pay);
  const text = (n: bigint) => `${tiny(n, money.decimals, 8)} ${money.symbol}`;
  const closed = isEmpty(p);
  const worth = closed ? ZERO : (priced?.close?.expected ?? null);
  const known = worth !== null && p.putIn !== null && (closed || priced?.holdings.complete);
  const profit = known ? worth + p.takenOut - p.putIn! : null;
  const all = p.arms.map((a) => a.arm.id);
  const lent = p.arms.filter((a) => a.units > ZERO).map((a) => a.arm.id);
  return (
    <div data-testid={`position-${p.id}`} style={{ marginBottom: 20 }}>
      <div className="bcv-title" style={{ marginBottom: 6 }}>
        <span className="bcv-name">{p.name}</span>
        <span className="pf-tag">{closed ? 'Closed' : new Date(p.createdAt).toLocaleDateString()}</span>
      </div>
      <PositionFigures
        putIn={p.putIn === null ? 'Not recorded' : text(p.putIn)}
        takenOut={text(p.takenOut)}
        worthNow={worth === null ? null : text(worth)}
        profit={profit === null ? null : { text: profitText(profit, p.putIn!, text), negative: profit < ZERO }}
      />
      {priced && !priced.holdings.complete && !closed && <p className="pf-warn">Part of this left your wallet, so the profit is unknown.</p>}
      {!closed &&
        p.arms.map(({ arm, units, tokens }) => {
          if (units === ZERO && Object.keys(tokens).length === 0) return null;
          const value = priced?.close?.byArm[arm.id];
          return (
            <div key={arm.id} className="oct-arm">
              <div>
                <div>{arm.name}</div>
                <div className="pf-sub mono">{value === undefined ? 'Value unknown' : text(value)}</div>
              </div>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onTake([arm.id])}>
                Take back
              </button>
            </div>
          );
        })}
      <div className="swap-actions">
        {closed ? (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRemove}>
            Remove from the list
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-ghost swap-cta" disabled={busy} onClick={() => onTake(all)}>
              Take everything back
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onTake(all, { shareBps: 5_000 })}>
              Take half
            </button>
          </>
        )}
      </div>
      {!closed && lent.length > 0 && priced && !priced.close && (
        <p className="pf-note">
          No pool can take this sale right now.{' '}
          <button type="button" className="pf-link" disabled={busy} onClick={() => onTake(lent, { sell: false })}>
            Withdraw what is lent without selling
          </button>
        </p>
      )}
    </div>
  );
}

const asInputs = (mix: Record<string, number>) => Object.fromEntries(Object.entries(mix).map(([id, n]) => [id, String(n)]));

/** A non-zero amount too small to show reads "< 0.000001", never "0". */
function tiny(n: bigint, decimals: number, digits: number): string {
  const shown = formatRawAmount(n.toString(), decimals, { maxFractionDigits: digits });
  return n > ZERO && /^0([.,]0*)?$/.test(shown) ? `< 0.${'0'.repeat(digits - 1)}1` : shown;
}

function profitText(profit: bigint, putIn: bigint, text: (n: bigint) => string): string {
  const pct = putIn > ZERO ? Number((profit * BigInt(10_000)) / putIn) / 100 : 0;
  return `${profit < ZERO ? '-' : '+'}${text(profit < ZERO ? -profit : profit)} (${pct > 0 ? '+' : ''}${pct.toFixed(2)}%)`;
}

export const RobinhoodStrategyPanel = () => <EvmStrategyPanel chain="robinhood" />;
export const BaseStrategyPanel = () => <EvmStrategyPanel chain="base" />;
export const ArbitrumStrategyPanel = () => <EvmStrategyPanel chain="arbitrum" />;
