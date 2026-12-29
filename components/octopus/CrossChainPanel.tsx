'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { NetworkTabs } from '@/components/ui/NetworkTabs';
import { BagComposerPriceImpactError } from '@/lib/bag-composer/errors';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { BAG_CHAINS } from '@/lib/config/chains';
import { APP_NETWORKS_LIST, isEvmNetwork, networkName, type AppNetwork } from '@/lib/config/networks';
import { STELLAR_EXPLORER } from '@/lib/config/stellar';
import { formatRawAmount, parseDecimalToRaw } from '@/lib/format';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { presetsFor } from '@/lib/strategy/catalog';
import { nextStep, statusOf, type Asset, type Branch, type BranchStatus, type Event, type Journey, type Money } from '@/lib/strategy/journey';
import {
  exclusively, loadJourneys, lookAt, previewJourney, record, removeJourney, runJourney, setReturn, startJourney, type BranchPreview,
} from '@/lib/strategy/journey-runner';
import { payToken } from '@/lib/strategy/ledger';
import { useWallet } from '@/lib/wallet-context';

// Octopus across networks: pay on one, invest on up to four, and bring the money back to the one you choose. Each branch
// shows where its money is, and can be continued or turned around from there. docs/OCTOPUS.md.

const ZERO = BigInt(0);
const FOLLOW_MS = 10_000;

interface Token { symbol: string; decimals: number }
function tokenOf(network: AppNetwork, asset: Asset): Token {
  if (!isEvmNetwork(network)) return { symbol: asset === 'xlm' ? 'XLM' : 'USDC', decimals: 7 };
  return payToken(network, asset === 'eth' ? 'NATIVE' : 'STABLE');
}
function showMoney(m: Money): string {
  const t = tokenOf(m.network, m.asset);
  return `${formatRawAmount(m.amount.toString(), t.decimals, { maxFractionDigits: 6 })} ${t.symbol}`;
}
const txUrl = (network: AppNetwork, hash: string) => (isEvmNetwork(network) ? `${BAG_CHAINS[network].explorerUrl}/tx/${hash}` : `${STELLAR_EXPLORER}/tx/${hash}`);
const time = (seconds: number) => (seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`);

function explain(err: unknown): string {
  const { message, rejected } = describeWalletError(err);
  return rejected ? 'You rejected the request in your wallet. Nothing after it was sent.' : message;
}
/** The loss the user would have to accept to go on, when that is what stopped the branch. */
const costOf = (err: unknown): number | null => {
  if (err instanceof BagComposerPriceImpactError) return err.impactBps;
  // The Stellar side is loaded on demand, so its error is known by its field.
  return err instanceof Error && 'costBps' in err && typeof err.costBps === 'number' ? err.costBps : null;
};

interface Choice { percent: string; strategy: string }
type Strategies = Partial<Record<AppNetwork, { id: string; name: string }[]>>;
const EVM_STRATEGIES: Strategies = Object.fromEntries(APP_NETWORKS_LIST.filter(isEvmNetwork).map((n) => [n, presetsFor(n).map(({ id, name }) => ({ id, name }))]));

export function CrossChainPanel() {
  const evm = useWallet();
  const stellar = useStellarWallet();
  const evmOwner = evm.isConnected ? evm.walletAddress : null;
  const stellarOwner = stellar.signer?.address ?? null;

  const [from, setFrom] = useState<AppNetwork>('base');
  const [asset, setAsset] = useState<Asset>('stable');
  const [amount, setAmount] = useState('20');
  const [strategies, setStrategies] = useState<Strategies>(EVM_STRATEGIES);
  const [choices, setChoices] = useState<Record<AppNetwork, Choice>>(() => Object.fromEntries(APP_NETWORKS_LIST.map((n) => [n, { percent: '25', strategy: isEvmNetwork(n) ? 'octopus' : '' }])) as Record<AppNetwork, Choice>);
  const [insist, setInsist] = useState<AppNetwork[]>([]);
  const [preview, setPreview] = useState<{ key: string; branches: BranchPreview[] } | null>(null);
  const [previewError, setPreviewError] = useState<{ key: string; text: string } | null>(null);
  const [journeys, setJourneys] = useState<Journey[]>([]);
  const [errors, setErrors] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [note, setNote] = useState<{ bad?: boolean; text: string } | null>(null);
  const left = useRef(false);

  const refresh = useCallback(() => setJourneys(loadJourneys()), []);
  useEffect(() => {
    left.current = false;
    refresh();
    return () => {
      left.current = true;
    };
  }, [refresh]);

  useEffect(() => {
    import('@/lib/strategy/stellar-branch').then((m) => m.strategiesOnStellar()).then(
      (list) => {
        setStrategies((s) => ({ ...s, stellar: list }));
        setChoices((c) => ({ ...c, stellar: { ...c.stellar, strategy: c.stellar.strategy || (list[0]?.id ?? '') } }));
      },
      () => setStrategies((s) => ({ ...s, stellar: [] }))
    );
  }, []);

  // Money on its way is followed whenever the page is open; that needs no wallet.
  const moving = journeys.filter((j) => j.branches.some((b) => statusOf(j, b) === 'MOVING')).map((j) => j.id).join();
  useEffect(() => {
    if (!moving || running) return;
    const look = () => moving.split(',').forEach((id) => void exclusively(id, () => lookAt(id, refresh)));
    look();
    const timer = setInterval(look, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [moving, running, refresh]);

  const token = tokenOf(from, asset);
  const parsed = parseDecimalToRaw(amount.trim(), token.decimals);
  const raw = parsed === null ? ZERO : BigInt(parsed);
  const bps = (n: AppNetwork) => Math.round(Number(choices[n].percent || 0) * 100) || 0;
  const sum = APP_NETWORKS_LIST.reduce((s, n) => s + bps(n), 0);
  const shares = APP_NETWORKS_LIST.flatMap((network) => {
    const strategy = strategies[network]?.find((s) => s.id === choices[network].strategy);
    return bps(network) > 0 && strategy ? [{ network, shareBps: bps(network), strategy }] : [];
  });
  const loading = bps('stellar') > 0 && strategies.stellar === undefined;
  const key = JSON.stringify([from, asset, raw.toString(), shares, insist, evmOwner, stellarOwner]);
  const ready = sum === 10_000 && raw > ZERO && !loading && shares.reduce((s, x) => s + x.shareBps, 0) === 10_000;

  useEffect(() => {
    if (!ready || running) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      previewJourney({ owner: { evm: evmOwner, stellar: stellarOwner }, from, asset, amount: raw, shares, insist }).then(
        (branches) => !cancelled && setPreview({ key, branches }),
        (err) => !cancelled && setPreviewError({ key, text: explain(err) })
      );
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key stands for every input
  }, [key, ready, running]);
  const current = preview?.key === key ? preview.branches : null;
  const problem = previewError?.key === key && !current ? previewError.text : null;
  const included = current?.filter((b) => b.plan.included) ?? [];
  const needsEvm = isEvmNetwork(from) || included.some((b) => isEvmNetwork(b.share.network));
  const signatures = included.length > 0 && included.every((b) => b.signatures !== null) ? included.reduce((s, b) => s + b.signatures!, 0) : null;

  const run = async (id: string) => {
    setRunning(id);
    setErrors((all) => Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(`${id}:`))));
    setNote({ text: 'Starting…' });
    try {
      const mine = await exclusively(id, async () => {
        const failed = await runJourney(id, { evm: evmOwner, stellar: stellar.signer, say: (text) => setNote({ text }), changed: refresh }, () => left.current);
        setErrors((all) => ({ ...all, ...Object.fromEntries(Object.entries(failed).map(([n, e]) => [`${id}:${n}`, e])) }));
        const stopped = Object.keys(failed).length;
        setNote(stopped ? { bad: true, text: `${stopped === 1 ? 'One branch' : `${stopped} branches`} stopped. The money is yours and where the list says; you can continue or take it back.` } : { text: 'Done. Every branch is where you wanted it.' });
      });
      if (!mine) setNote({ bad: true, text: 'Another tab is working on this strategy.' });
    } catch (err) {
      setNote({ bad: true, text: explain(err) });
    }
    setRunning(null);
    refresh();
  };

  const start = () => {
    try {
      const j = startJourney({ owner: { evm: evmOwner, stellar: stellarOwner }, from, asset, amount: raw, previews: current! });
      refresh();
      void run(j.id);
    } catch (err) {
      setNote({ bad: true, text: `Nothing was sent. ${explain(err)}` });
    }
  };

  /** Books what the user wants for these branches, then goes on. */
  const want = (j: Journey, networks: AppNetwork[], event: Event, go = true) => {
    for (const n of networks) record(j.id, n, event);
    refresh();
    if (go) void run(j.id);
  };

  const missing = !evmOwner && needsEvm ? 'evm' : !stellarOwner && from === 'stellar' ? 'stellar' : null;
  const blocker = sum !== 10_000 ? 'Shares must total 100%' : raw <= ZERO ? 'Enter an amount' : null;

  return (
    <div className="create3-grid">
      <section className="create3-card" aria-label="Networks">
        <div className="create3-card-head">
          <h2>Where it goes</h2>
          <span className={sum === 10_000 ? 'create3-ready ok' : 'create3-ready'}>{sum / 100}%</span>
        </div>
        {APP_NETWORKS_LIST.map((n) => (
          <div key={n} className="oct-weight">
            <span>
              {networkName(n)}
              <select style={{ display: 'block', marginTop: 4 }} aria-label={`Strategy on ${networkName(n)}`} value={choices[n].strategy} disabled={!!running || !strategies[n]?.length} onChange={(e) => setChoices((c) => ({ ...c, [n]: { ...c[n], strategy: e.target.value } }))}>
                {(strategies[n] ?? []).map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </span>
            <input type="number" min={0} max={100} step={1} inputMode="decimal" className="alloc-num" aria-label={`${networkName(n)}, percent`} value={choices[n].percent} disabled={!!running} onChange={(e) => setChoices((c) => ({ ...c, [n]: { ...c[n], percent: e.target.value } }))} />
            <span>%</span>
          </div>
        ))}
        <div className="swap-actions">
          {!evmOwner && <button type="button" className="btn btn-ghost" onClick={() => void evm.connect()}>Connect EVM wallet</button>}
          {!stellarOwner && <button type="button" className="btn btn-ghost" onClick={() => void stellar.connect()}>Connect Stellar wallet</button>}
        </div>
        {stellar.error && <p className="pf-note pf-down">{stellar.error}</p>}
      </section>

      <section className="create3-card create3-card-hot" aria-label="Invest across networks">
        <div className="create3-card-head">
          <h2>Pay from</h2>
          {isEvmNetwork(from) && (
            <div className="swap-money" role="radiogroup" aria-label="Pay with">
              {(['stable', 'eth'] as const).map((a) => (
                <button key={a} type="button" role="radio" aria-checked={asset === a} className={asset === a ? 'token-pill active' : 'token-pill'} disabled={!!running} onClick={() => { setAsset(a); setAmount(a === 'eth' ? '0.002' : '20'); }}>
                  {tokenOf(from, a).symbol}
                </button>
              ))}
            </div>
          )}
        </div>
        <NetworkTabs networks={APP_NETWORKS_LIST} value={from} onChange={(n) => { setFrom(n); if (!isEvmNetwork(n) && asset !== 'stable') { setAsset('stable'); setAmount('20'); } }} />
        <div className="swap-box">
          <div className="swap-box-label"><span>You pay</span></div>
          <div className="swap-amount-row">
            <input className="swap-amount mono" inputMode="decimal" aria-label={`Amount in ${token.symbol}`} value={amount} disabled={!!running} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
            <b>{token.symbol}</b>
          </div>
        </div>
        {problem && <p role="alert" className="pf-note pf-down">{problem}</p>}
        {!current && !problem && !blocker && <p className="pf-note">Comparing bridges…</p>}
        {current?.map((b) => (
          <div key={b.share.network} className="oct-arm" data-testid={`preview-${b.share.network}`}>
            <div>
              {networkName(b.share.network)}{b.plan.included ? `, ${b.share.strategy.name}` : ': left out'}
              <div className="pf-sub">
                {b.plan.included
                  ? b.plan.transfer
                    ? `${showMoney({ network: from, asset, amount: b.pays })} over ${b.bridge}, about ${showMoney(b.arrives!)} arrives. Costs ${(b.plan.transfer.costBps / 100).toFixed(2)}%, about ${time(b.plan.transfer.seconds)}.`
                    : `${showMoney({ network: from, asset, amount: b.pays })}, no transfer needed.`
                  : `${b.reason} Its share goes to the others.`}
              </div>
              {b.warnings.map((w) => <div key={w} className="pf-warn">{w}</div>)}
            </div>
            {!b.plan.included && b.plan.reason === 'TOO_EXPENSIVE' && (
              <button type="button" className="btn btn-ghost" disabled={!!running} onClick={() => setInsist((l) => [...l, b.share.network])}>Include anyway</button>
            )}
          </div>
        ))}
        {signatures !== null && (
          <p className="pf-note">
            Up to {signatures} wallet confirmations in all, on {new Set([from, ...included.map((b) => b.share.network)]).size} networks. Money that arrives waits in your own wallet until you confirm the next step.
          </p>
        )}
        <button
          type="button" className="btn btn-primary swap-cta"
          disabled={!!running || evm.isConnecting || stellar.isConnecting || (!missing && (!current || included.length === 0 || blocker !== null))}
          onClick={() => (missing === 'evm' ? void evm.connect() : missing === 'stellar' ? void stellar.connect() : start())}
        >
          {running && <Loader2 size={14} className="animate-spin" />}
          {missing === 'evm' ? 'Connect wallet' : missing === 'stellar' ? 'Connect Stellar wallet' : (blocker ?? 'Invest across networks')}
        </button>
        <div role="status" aria-live="polite">{note && <p className={`swap-note ${note.bad ? 'pf-down' : ''}`}>{note.text}</p>}</div>
        <p className="create3-note">Moving between networks cannot be one transaction, so the branches finish one by one. Test networks and test money only.</p>
      </section>

      {journeys.length > 0 && (
        <section className="create3-card" aria-label="Your strategies across networks">
          <div className="create3-card-head"><h2>Your strategies across networks</h2></div>
          {journeys.map((j) => (
            <JourneyCard
              key={j.id} journey={j} busy={running !== null} errors={errors}
              onRun={() => void run(j.id)} onWant={(networks, event, go) => want(j, networks, event, go)}
              onReturnTo={(n) => { setReturn(j.id, n); refresh(); }}
              onRemove={() => { removeJourney(j.id); refresh(); }}
            />
          ))}
          <p className="create3-note">This list is kept in this browser. Without it the money is still in your own wallets and positions, but the page no longer knows which step comes next.</p>
        </section>
      )}
    </div>
  );
}

const STATUS: Record<BranchStatus, string> = {
  READY_TO_SEND: 'Ready to send', MOVING: 'On its way', NEEDS_CLAIM: 'Arrived, waiting for you to receive it', READY_TO_OPEN: 'Arrived, ready to invest',
  INVESTED: 'Invested', READY_TO_CLOSE: 'Ready to take back', IN_WALLET: 'In your wallet', EMPTY: 'Finished',
};

function whereIs(b: Branch): string {
  if (b.transfer) return `${showMoney(b.transfer.sent)} from ${networkName(b.transfer.from)} to ${networkName(b.transfer.to)} over ${b.transfer.bridge}`;
  if (b.position) return `${b.strategy.name} on ${networkName(b.network)}`;
  return b.money ? `${showMoney(b.money)} on ${networkName(b.money.network)}` : '';
}

function JourneyCard({ journey: j, busy, errors, onRun, onWant, onReturnTo, onRemove }: {
  journey: Journey; busy: boolean; errors: Record<string, unknown>;
  onRun: () => void; onWant: (networks: AppNetwork[], event: Event, go?: boolean) => void; onReturnTo: (n: AppNetwork) => void; onRemove: () => void;
}) {
  const open = j.branches.filter((b) => nextStep(j, b).kind !== 'NONE');
  // Everything that is not home yet can be brought back.
  const away = j.branches.filter((b) => b.goal !== 'RETURN' && (b.position || b.transfer || (b.money && b.money.amount > ZERO && b.money.network !== j.returnTo)));
  const unsent = j.branches.filter((b) => b.goal === 'INVEST' && b.money?.network === j.returnTo);
  return (
    <div data-testid={`journey-${j.id}`} style={{ marginBottom: 20 }}>
      <div className="bcv-title" style={{ marginBottom: 6 }}>
        <span className="bcv-name">{showMoney(j.paid)} from {networkName(j.from)}</span>
        <span className="pf-tag">{new Date(j.createdAt).toLocaleDateString()}</span>
      </div>
      {j.branches.map((b) => {
        const err = errors[`${j.id}:${b.network}`];
        const cost = err ? costOf(err) : null;
        const status = statusOf(j, b);
        return (
          <div key={b.network} className="oct-arm" data-testid={`branch-${b.network}`}>
            <div>
              {networkName(b.network)}: {STATUS[status]}
              <div className="pf-sub mono">{whereIs(b)}</div>
              {!!err && <div className="pf-warn">{explain(err)}</div>}
              {b.log.length > 0 && (
                <div className="pf-sub">
                  {b.log.map((l, i) => (
                    <span key={i}>{i > 0 && ', '}{l.hash ? <a href={txUrl(l.network, l.hash)} target="_blank" rel="noreferrer">{l.text}</a> : l.text}</span>
                  ))}
                </div>
              )}
              {cost !== null && (
                <div className="swap-actions">
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onWant([b.network], { kind: 'ACCEPT_COST', maxCostBps: Math.min(10_001, cost + 200) })}>
                    Go on, losing up to {(Math.min(10_000, cost + 200) / 100).toFixed(0)}%
                  </button>
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onWant([b.network], { kind: 'GOAL', goal: 'KEEP' }, false)}>Leave it there</button>
                </div>
              )}
            </div>
            {b.goal === 'INVEST' && (b.position || b.transfer || (b.money && b.money.network !== j.returnTo)) ? (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onWant([b.network], { kind: 'GOAL', goal: 'RETURN' })}>Take back</button>
            ) : b.goal === 'KEEP' && b.money ? (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onWant([b.network], { kind: 'GOAL', goal: 'INVEST' })}>Invest again</button>
            ) : null}
          </div>
        );
      })}
      <label className="oct-weight" style={{ marginTop: 10 }}>
        <span>Money comes back to</span>
        <select value={j.returnTo} disabled={busy} onChange={(e) => onReturnTo(e.target.value as AppNetwork)}>
          {APP_NETWORKS_LIST.map((n) => <option key={n} value={n}>{networkName(n)}</option>)}
        </select>
      </label>
      <div className="swap-actions">
        {open.length > 0 && <button type="button" className="btn btn-primary" disabled={busy} onClick={onRun}>Continue</button>}
        {away.length > 0 && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onWant([...away, ...unsent].map((b) => b.network), { kind: 'GOAL', goal: 'RETURN' })}>Take everything back</button>}
        {away.length === 0 && open.length > 0 && unsent.length === open.length && <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRemove}>Cancel, nothing was sent</button>}
        {open.length === 0 && j.branches.every((b) => !b.position && !b.transfer) && <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRemove}>Remove from the list</button>}
      </div>
    </div>
  );
}
