'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { parseUnits, type Arm, type OpenQuote, type Strategy, type StrategyPosition } from '@bagprotocol/stellar';
import { ActionNote } from '@/components/stellar/ActionNote';
import { STELLAR, STELLAR_NATIVE, stellarSymbol } from '@/lib/config/stellar';
import { bagClient, explainStellarError, showUnits, strategyClient } from '@/lib/stellar/client';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarBalances } from '@/lib/stellar/use-balances';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { PositionFigures } from './PositionFigures';
import { WeightBar } from './WeightBar';

// Octopus on Stellar: one signature opens or closes a strategy (the strategy contract calls the basket registry, the
// composer and the lending pool). Paid in XLM.

const base = STELLAR_NATIVE;
const BASE_TOKENS = [base.address];
/** Stellar accounts must keep a small XLM reserve, and fees are paid in XLM. */
const RESERVE = parseUnits('5');
const REFRESH_MS = 15_000;
const NEWEST = 20;
const MAX_ARMS = 5;

const poolName = (address: string) => STELLAR.strategies.pools.find((p) => p.address === address)?.name ?? 'a lending pool';
const isOpen = (p: StrategyPosition | undefined) => Boolean(p?.arms.some((a) => a.value !== 0n));
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

export function profitText(profit: bigint, putIn: bigint): string {
  const percent = putIn > 0n ? Number((profit * 10_000n) / putIn) / 100 : 0;
  return `${profit > 0n ? '+' : ''}${showUnits(profit, 5)} (${percent > 0 ? '+' : ''}${percent.toFixed(2)}%)`;
}

interface Loaded {
  strategies: Strategy[];
  bagNames: Map<number, string>;
  rates: Map<string, number>;
}

async function load(): Promise<Loaded> {
  const count = await strategyClient.count();
  const strategies = await Promise.all(Array.from({ length: Math.min(count, NEWEST) }, (_, i) => strategyClient.get(count - 1 - i)));
  const arms = strategies.flatMap((s) => s.arms);
  const bagIds = [...new Set(arms.flatMap((a) => (a.kind === 'bag' ? [a.bagId] : [])))];
  const pools = [...new Set(arms.flatMap((a) => (a.kind === 'lend' ? [a.pool] : [])))];
  const [names, rates] = await Promise.all([
    Promise.all(bagIds.map(async (id) => [id, (await bagClient.getBag(id)).name] as const)),
    // A rate that cannot be read leaves the strategy usable.
    Promise.all(pools.map(async (pool) => [pool, await strategyClient.lendingRate(pool, base.address).catch(() => null)] as const)),
  ]);
  return { strategies, bagNames: new Map(names), rates: new Map(rates.flatMap(([p, r]) => (r === null ? [] : [[p, r] as const]))) };
}

export function StellarStrategyPanel() {
  const { signer, connect, isConnecting, error: walletError } = useStellarWallet();
  const { status, busy, run } = useStellarAction();
  const [data, setData] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [positions, setPositions] = useState<ReadonlyMap<number, StrategyPosition>>(new Map());
  const [amount, setAmount] = useState('100');
  const [quote, setQuote] = useState<{ id: number; amount: string; value: OpenQuote } | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteRound, setQuoteRound] = useState(0);
  const user = signer?.address;
  const { balances, refresh: refreshBalance } = useStellarBalances(user, BASE_TOKENS);
  const currentUser = useRef(user);
  currentUser.current = user;

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await load();
      setData(next);
      setSelected((s) => s ?? next.strategies[0]?.id ?? null);
    } catch (err) {
      setLoadError(explainStellarError(err));
    }
  }, []);
  useEffect(() => void reload(), [reload]);

  const strategies = data?.strategies;
  const readPositions = useCallback(async () => {
    if (!user || !strategies) return new Map<number, StrategyPosition>();
    const found = await Promise.all(strategies.map(async (s) => [s.id, await strategyClient.position(user, s.id)] as const));
    const next = new Map(found.flatMap(([id, p]) => (p ? [[id, p] as const] : [])));
    if (currentUser.current === user) setPositions(next);
    return next;
  }, [user, strategies]);

  useEffect(() => {
    setPositions(new Map());
    readPositions().catch(console.error);
  }, [readPositions]);

  const strategy = strategies?.find((s) => s.id === selected);
  const position = selected === null ? undefined : positions.get(selected);
  const open = isOpen(position);

  // Interest grows by the ledger. Only an open position on screen is worth watching.
  useEffect(() => {
    if (!open || busy) return;
    const timer = setInterval(() => {
      if (!document.hidden) readPositions().catch(console.error);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, busy, readPositions]);

  useEffect(() => {
    if (selected === null || creating) return;
    let cancelled = false;
    setQuoteError(null);
    const timer = setTimeout(async () => {
      try {
        const value = await strategyClient.quoteOpen(selected, parseUnits(amount));
        if (!cancelled) setQuote({ id: selected, amount, value });
      } catch (err) {
        if (!cancelled) setQuoteError(explainStellarError(err));
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selected, amount, creating, quoteRound]);
  // A quote is only used for exactly what is on screen.
  const current = quote && quote.id === selected && quote.amount === amount ? quote.value : null;

  const armName = (arm: Arm) => (arm.kind === 'bag' ? (data?.bagNames.get(arm.bagId) ?? `Bag ${arm.bagId}`) : `Lend on ${poolName(arm.pool)}`);

  /** The next read can come from a server that has not seen the transaction yet, so look a few times. */
  const settle = async (id: number) => {
    const total = (p?: StrategyPosition) => (p ? p.deposited + p.withdrawn : 0n);
    const before = total(positions.get(id));
    for (let i = 0; i < 4; i++) {
      if (i) await wait(1_500);
      const next = await readPositions().catch(() => null);
      if (next && total(next.get(id)) !== before) break;
    }
    await refreshBalance();
  };

  const invest = async () => {
    if (!signer) return void connect();
    const q = current;
    if (!q) return;
    await run('Confirm in your wallet…', async () => {
      if ((await bagClient.balance(base.address, signer.address)) < q.amountIn + RESERVE) {
        throw new Error(`You need this amount plus about ${showUnits(RESERVE)} ${base.symbol} for fees and the account reserve.`);
      }
      const { hash } = await strategyClient.open(q, signer);
      await settle(q.strategyId);
      return { message: `${showUnits(q.amountIn)} ${base.symbol} is now in ${q.arms.length} ${q.arms.length === 1 ? 'place' : 'places'}, all in your name.`, hash };
    });
    setQuoteRound((n) => n + 1);
  };

  /** Takes back one arm, or everything when no arm is given. */
  const takeBack = async (s: Strategy, only?: number) => {
    if (!signer) return void connect();
    await run('Finding the best routes back, then confirm in your wallet…', async () => {
      const shares = s.arms.map((_, i) => (only === undefined || only === i ? 10_000 : 0));
      const { hash, value } = await strategyClient.close(await strategyClient.quoteClose(signer.address, s.id, shares), signer);
      await settle(s.id);
      return { message: `${showUnits(value)} ${base.symbol} is back in your wallet.`, hash };
    });
    setQuoteRound((n) => n + 1);
  };

  if (!data) {
    return loadError ? (
      <p role="alert" className="pf-note pf-down">
        Strategies could not be loaded: {loadError}{' '}
        <button type="button" className="pf-link" onClick={() => void reload()}>
          Retry
        </button>
      </p>
    ) : (
      <p className="pf-note">Loading strategies…</p>
    );
  }

  const balance = balances.get(base.address);
  return (
    <div className="create3-grid">
      <section className="create3-card" aria-label="Strategies">
        <div className="create3-card-head">
          <h2>Strategies</h2>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setCreating(true)}>
            <Plus size={14} /> Create
          </button>
        </div>
        {data.strategies.length === 0 && <p className="create3-note">No strategies yet. Create the first one.</p>}
        {data.strategies.map((s) => {
          const p = positions.get(s.id);
          const active = !creating && s.id === selected;
          return (
            <button
              key={s.id}
              type="button"
              aria-pressed={active}
              className={active ? 'oct-item active' : 'oct-item'}
              disabled={busy}
              onClick={() => {
                setCreating(false);
                setSelected(s.id);
              }}
            >
              <span className="bcv-title">
                <span className="bcv-name">{s.name}</span>
                {isOpen(p) && p!.value !== null && (
                  <span className="pf-tag">
                    You have {showUnits(p!.value, 2)} {base.symbol}
                  </span>
                )}
              </span>
              <WeightBar parts={s.arms.map((a) => ({ label: armName(a), weightBps: a.weightBps }))} />
            </button>
          );
        })}
      </section>

      {creating ? (
        <CreateStrategy
          onDone={async (id) => {
            await reload();
            setCreating(false);
            setSelected(id);
          }}
          onCancel={() => setCreating(false)}
        />
      ) : (
        strategy && (
          <section className="create3-card create3-card-hot" aria-label={`Invest in ${strategy.name}`}>
            <div className="create3-card-head">
              <h2>{strategy.name}</h2>
              <span className="create3-ready">ONE SIGNATURE</span>
            </div>
            <div className="swap-box">
              <div className="swap-box-label">
                <span>You pay</span>
                {balance != null && <span className="mono">Balance {showUnits(balance, 2)} {base.symbol}</span>}
              </div>
              <div className="swap-amount-row">
                <input className="swap-amount mono" inputMode="decimal" aria-label={`Amount in ${base.symbol}`} value={amount} disabled={busy} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
                <b>{base.symbol}</b>
              </div>
            </div>
            {quoteError ? (
              <p role="alert" className="pf-note pf-down">{quoteError}</p>
            ) : current ? (
              <table className="positions-table">
                <thead>
                  <tr>
                    <th>Goes to</th>
                    <th>{base.symbol}</th>
                    <th>You get at least</th>
                  </tr>
                </thead>
                <tbody>
                  {current.arms.map((arm, i) => {
                    const rate = arm.kind === 'lend' ? data.rates.get(arm.pool) : undefined;
                    return (
                      <tr key={i}>
                        <td>{armName(arm)}</td>
                        <td className="mono">{showUnits(arm.amountIn)}</td>
                        <td className="mono">
                          {arm.bag
                            ? arm.bag.positions.map((p) => (
                                <div key={p.token}>
                                  {showUnits(p.leg?.minOut ?? p.amountIn)} {stellarSymbol(p.token)}
                                </div>
                              ))
                            : rate === undefined
                              ? 'Interest'
                              : `${(rate * 100).toFixed(rate < 0.1 ? 2 : 0)}% a year now`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p className="pf-note">Finding the best routes…</p>
            )}
            <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || (!!signer && !current)} onClick={() => void invest()}>
              {(busy || isConnecting) && <Loader2 size={14} className="animate-spin" />}
              {signer ? 'Invest' : 'Connect Stellar wallet'}
            </button>
            {walletError && !signer && <p role="alert" className="pf-note pf-down">{walletError}</p>}
            <ActionNote status={status} />
            <p className="create3-note">If any part misses its minimum, nothing happens. Lending rates are the test pool&apos;s and are far above real ones.</p>
          </section>
        )
      )}

      {!creating && strategy && position && (
        <section className="create3-card" aria-label="Your position">
          <div className="create3-card-head">
            <h2>Your position</h2>
          </div>
          <PositionFigures
            putIn={`${showUnits(position.deposited)} ${base.symbol}`}
            takenOut={`${showUnits(position.withdrawn)} ${base.symbol}`}
            worthNow={position.value === null ? null : `${showUnits(position.value, 5)} ${base.symbol}`}
            profit={position.profit === null ? null : { text: profitText(position.profit, position.deposited), negative: position.profit < 0n }}
          />
          {open &&
            position.arms.map((held, i) => (
              <div key={i} className="oct-arm">
                <div>
                  <div>{armName(held.arm)}</div>
                  <div className="pf-sub mono">{held.value === null ? 'Value unknown' : `${showUnits(held.value, 5)} ${base.symbol}`}</div>
                  {held.moved && <div className="pf-warn">Part of it left this wallet.</div>}
                </div>
                <button type="button" className="btn btn-ghost" disabled={busy || held.value === 0n} onClick={() => void takeBack(strategy, i)}>
                  Take back
                </button>
              </div>
            ))}
          {open && (
            <button type="button" className="btn btn-ghost swap-cta" disabled={busy} onClick={() => void takeBack(strategy)}>
              Take everything back
            </button>
          )}
          <p className="create3-note">At the price you would get by selling now. Swap fees count as a loss at first.</p>
        </section>
      )}
    </div>
  );
}

function CreateStrategy({ onDone, onCancel }: { onDone: (id: number) => Promise<void>; onCancel: () => void }) {
  const { signer, connect, isConnecting } = useStellarWallet();
  const { status, busy, run } = useStellarAction();
  const [name, setName] = useState('');
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [bags, setBags] = useState<{ id: number; name: string }[]>([]);

  useEffect(() => {
    fetch('/api/stellar/bags')
      .then((r) => (r.ok ? r.json() : { bags: [] }))
      .then((b: { bags: StellarBagRecord[] }) => setBags(b.bags.slice(0, 8)))
      .catch(() => {}); // Lending pools can still be chosen.
  }, []);

  const targets = [
    ...STELLAR.strategies.pools.map((p) => ({ key: p.address, label: `Lend on ${p.name}`, target: { kind: 'lend' as const, pool: p.address } })),
    ...bags.map((b) => ({ key: String(b.id), label: b.name, target: { kind: 'bag' as const, bagId: b.id } })),
  ];
  const bps = (key: string) => Math.round(Number(weights[key] || 0) * 100) || 0;
  const used = targets.filter((t) => bps(t.key) > 0);
  const total = used.reduce((sum, t) => sum + bps(t.key), 0);
  const blocker = !name.trim() ? 'Name your strategy' : used.length > MAX_ARMS ? `Choose at most ${MAX_ARMS} places` : total !== 10_000 ? 'Shares must total 100%' : null;

  const create = async () => {
    const wallet = signer ?? (await connect());
    if (!wallet) return;
    await run('Confirm the new strategy in your wallet…', async () => {
      const { hash, value } = await strategyClient.create(name.trim(), base.address, used.map((t) => ({ ...t.target, weightBps: bps(t.key) })), wallet);
      await onDone(value);
      return { message: 'Your strategy is live.', hash };
    });
  };

  return (
    <section className="create3-card create3-card-hot" aria-label="Create a strategy">
      <div className="create3-card-head">
        <h2>Create a strategy</h2>
        <span className={blocker ? 'create3-ready' : 'create3-ready ok'}>{total / 100}%</span>
      </div>
      <div className="field">
        <label htmlFor="strategy-name">Name</label>
        <input id="strategy-name" type="text" maxLength={48} value={name} onChange={(e) => setName(e.target.value)} placeholder="My strategy" />
      </div>
      {targets.map((t) => (
        <label key={t.key} className="oct-weight">
          <span>{t.label}</span>
          <input type="number" min={0} max={100} step={0.01} inputMode="decimal" placeholder="0" className="alloc-num" aria-label={`${t.label}, percent`} value={weights[t.key] ?? ''} onChange={(e) => setWeights((w) => ({ ...w, [t.key]: e.target.value }))} />
          <span>%</span>
        </label>
      ))}
      <div className="swap-actions">
        <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || blocker !== null} onClick={() => void create()}>
          {blocker ?? (signer ? 'Create strategy' : 'Connect wallet and create')}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ActionNote status={status} />
      <p className="create3-note">Shares cannot be changed later.</p>
    </section>
  );
}
