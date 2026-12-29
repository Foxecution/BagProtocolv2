'use client';

import { useMemo, useState } from 'react';
import { ArrowRightLeft, Landmark, Loader2, Plus, Send, ShoppingBasket, Vault, X, type LucideIcon } from 'lucide-react';
import { NETWORKS, type NetworkId } from '@/lib/bridge-router';
import { assetDecimals, assetSymbol, showCost, showSeconds, txLink } from '@/lib/bridge-router/assets';
import { networkName } from '@/lib/config/networks';
import { formatRawAmount, parseDecimalToRaw, rawToPlainDecimal } from '@/lib/format';
import { StepError, checkFlow, quoteFlow, tokenOf, type FlowQuote, type Money, type PreparedStage } from '@/lib/steps';
import { append, listed, possible, resolve, showToken, tokenInfo, type Draft, type Spot } from '@/lib/steps/draft';
import { useAssetBalance } from '@/hooks/use-asset-balance';
import { useFlow } from '@/hooks/use-flow';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';
import { SidePicker, type Side } from './MoveMoney';

// Several actions with one amount: swap, buy a basket, lend, deposit, send to another network and carry on there. The
// engine is lib/steps (docs/STEPS.md); this screen picks the steps, shows what comes out and signs stage by stage.

const KINDS: Record<Draft['kind'], { title: string; icon: LucideIcon }> = {
  SWAP: { title: 'Swap', icon: ArrowRightLeft },
  BUY: { title: 'Buy a basket', icon: ShoppingBasket },
  VAULT: { title: 'Earn in a vault', icon: Vault },
  LEND: { title: 'Lend on Aave', icon: Landmark },
  BRIDGE: { title: 'Send to another network', icon: Send },
};
const START: Draft[] = [
  { kind: 'VAULT', share: 50 },
  { kind: 'BUY', symbols: listed('base').map((t) => t.symbol), share: 100 },
];
const SHARES = [25, 50, 75, 100];
const MAX_STEPS = 10;

function StepRow({ index, draft, at, error, disabled, onChange, onRemove }: { index: number; draft: Draft; at: Spot; error: string | null; disabled: boolean; onChange: (d: Draft) => void; onRemove: () => void }) {
  const { title, icon: Icon } = KINDS[draft.kind];
  const n = index + 1;
  const stable = at.network === 'stellar' ? 'USDC' : assetSymbol(at.network, 'stable');
  return (
    <li className="step-row" aria-label={`Step ${n}: ${title}`}>
      <div className="step-top">
        <span className="step-icon">
          <Icon size={16} />
        </span>
        <span>
          <b>{title}</b>
          <small>
            {draft.kind === 'BRIDGE' ? 'From' : 'On'} {networkName(at.network)}
          </small>
        </span>
        <button type="button" className="step-remove" aria-label={`Remove step ${n}`} disabled={disabled} onClick={onRemove}>
          <X size={15} />
        </button>
      </div>
      <div className="step-set">
        {draft.kind === 'SWAP' && (
          <label>
            Everything into{' '}
            <select aria-label={`Step ${n}: token`} value={draft.want} disabled={disabled} onChange={(e) => onChange({ ...draft, want: e.target.value })}>
              <option value="eth">ETH</option>
              <option value="stable">{stable}</option>
              {listed(at.network).map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </label>
        )}
        {draft.kind === 'BUY' &&
          listed(at.network).map((t) => {
            const on = draft.symbols.includes(t.symbol);
            return (
              <button key={t.symbol} type="button" className={`chip${on ? ' active' : ''}`} aria-pressed={on} title={t.name} disabled={disabled} onClick={() => onChange({ ...draft, symbols: on ? draft.symbols.filter((s) => s !== t.symbol) : [...draft.symbols, t.symbol] })}>
                {t.symbol}
              </button>
            );
          })}
        {draft.kind === 'BRIDGE' && (
          <label>
            Everything to{' '}
            <select aria-label={`Step ${n}: network`} value={draft.to} disabled={disabled} onChange={(e) => onChange({ ...draft, to: e.target.value as NetworkId, asset: e.target.value === 'stellar' ? 'stable' : draft.asset })}>
              {NETWORKS.filter((id) => id !== at.network || id === draft.to).map((id) => (
                <option key={id} value={id}>
                  {networkName(id)}
                </option>
              ))}
            </select>
          </label>
        )}
        {'share' in draft && (
          <label className="step-share">
            Use{' '}
            <select aria-label={`Step ${n}: share`} value={draft.share} disabled={disabled} onChange={(e) => onChange({ ...draft, share: Number(e.target.value) })}>
              {SHARES.map((s) => (
                <option key={s} value={s}>
                  {s === 100 ? 'all that is left' : `${s}% of what is left`}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {error && (
        <p role="alert" className="swap-note pf-down">
          {error}
        </p>
      )}
    </li>
  );
}

/** Where the money ends up, network by network. */
function outcome(quote: FlowQuote): { key: string; what: string; where: string }[] {
  const rows = quote.stages.flatMap((s, i) =>
    s.kind !== 'RUN'
      ? []
      : s.plan.gains.map((g, j) => ({
          key: `${i}-${j}`,
          what: showToken(s.network, g.token, g.expected),
          where: `${g.place === 'AAVE' ? 'Aave' : g.place ? 'Vault' : 'Your wallet'}, ${networkName(s.network)}`,
        }))
  );
  if (quote.end && quote.end.amount > BigInt(0)) rows.push({ key: 'end', what: showToken(quote.end.network, quote.end.token, quote.end.amount), where: `Your wallet, ${networkName(quote.end.network)}` });
  return rows;
}

const networkOf = (s: PreparedStage): NetworkId => (s.kind === 'RUN' ? s.network : s.route.legs[0].from);

export function ComposeSteps() {
  const wallet = useWallet();
  const stellar = useStellarWallet();
  const flow = useFlow();
  const [from, setFrom] = useState<Side>({ network: 'base', asset: 'stable' });
  const [amount, setAmount] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>(START);
  const [round, setRound] = useState(0);

  const evmAddress = wallet.isConnected && wallet.walletAddress ? wallet.walletAddress : null;
  const stellarAddress = stellar.signer?.address;
  const balance = useAssetBalance(from.network, from.asset, evmAddress, stellarAddress);
  const decimals = assetDecimals(from.network, from.asset);
  const parsed = parseDecimalToRaw(amount.trim(), decimals);
  const raw = parsed === null ? BigInt(0) : BigInt(parsed);

  const start = useMemo<Spot>(() => ({ network: from.network, token: tokenOf(from.network, from.asset) }), [from]);
  const { steps, spots } = useMemo(() => resolve(start, drafts), [start, drafts]);
  const problem = useMemo(() => {
    if (drafts.length === 0) return null;
    try {
      checkFlow({ ...start, amount: BigInt(1) }, steps);
      return null;
    } catch (e) {
      return e as Error;
    }
  }, [start, steps, drafts.length]);
  const wrongStep = problem instanceof StepError ? problem.index : null;

  const touches = (stellarSide: boolean) => spots.some((s) => (s.network === 'stellar') === stellarSide);
  const needsEvm = !evmAddress && touches(false);
  const needsStellar = !stellarAddress && touches(true);
  const short = raw > BigInt(0) && balance.usable !== null && raw > balance.usable;
  const money: Money | null = raw > BigInt(0) && !short && !problem && steps.length > 0 && !needsEvm && !needsStellar ? { ...start, amount: raw } : null;
  const locked = flow.busy || flow.saved !== null;
  const key = money && !locked ? JSON.stringify([start, `${raw}`, steps, evmAddress, stellarAddress]) : null;
  const { quote, error, loading } = useQuote<FlowQuote>(key, () => quoteFlow(money!, steps, { evm: evmAddress as `0x${string}`, stellar: stellarAddress }), round);

  const last = spots[spots.length - 1];
  const addable = drafts.length < MAX_STEPS && wrongStep === null ? possible(last) : [];
  const bridges = quote?.stages.flatMap((s) => (s.kind === 'SEND' ? [s.route] : [])) ?? [];
  const impact = Math.max(0, ...(quote?.stages.map((s) => (s.kind === 'RUN' ? s.plan.impactBps : 0)) ?? []));
  const later = [...new Set(quote?.stages.slice(1).map(networkOf) ?? [])].filter((n) => n !== from.network && n !== 'stellar');

  const go = async () => {
    if (!money || !quote) return;
    await flow.start(money, steps, quote);
    balance.refetch();
    setRound((n) => n + 1);
  };

  const button = needsEvm
    ? { text: wallet.isConnecting ? 'Connecting…' : 'Connect wallet', onClick: () => void wallet.connect(), off: wallet.isConnecting }
    : needsStellar
      ? { text: stellar.isConnecting ? 'Connecting…' : 'Connect Stellar wallet', onClick: () => void stellar.connect(), off: stellar.isConnecting }
      : {
          text: flow.busy
            ? 'Working…'
            : flow.saved
              ? 'Finish the open steps first'
              : drafts.length === 0
                ? 'Add a step'
                : problem
                  ? 'Fix the marked step'
                  : raw <= BigInt(0)
                    ? 'Enter an amount'
                    : short
                      ? `Not enough ${assetSymbol(from.network, from.asset)}`
                      : loading
                        ? 'Trying the steps…'
                        : quote
                          ? 'Start'
                          : 'Not possible right now',
          onClick: () => void go(),
          off: locked || !quote || loading,
        };

  const open = flow.saved;
  const done = flow.end;
  const log = (open ?? done)?.flow.log ?? [];

  return (
    <div className="move-grid">
      <div role="region" className="create3-card" aria-label="Combine steps">
        <div className="swap-box">
          <div className="swap-box-label">
            <span>Start with</span>
            {balance.raw !== null && (
              <span className="mono swap-balance">
                Balance {formatRawAmount(`${balance.raw}`, decimals, { maxFractionDigits: from.asset === 'eth' ? 5 : 2 })}{' '}
                <button type="button" className="link-button" disabled={locked || !balance.usable} onClick={() => setAmount(rawToPlainDecimal(balance.usable!, decimals))}>
                  MAX
                </button>
              </span>
            )}
          </div>
          <div className="swap-amount-row move-row">
            <input className="swap-amount mono" inputMode="decimal" placeholder="0" aria-label="Amount to start with" value={amount} disabled={locked} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
            <SidePicker label="Start with" side={from} disabled={locked} onChange={setFrom} />
          </div>
        </div>

        <ol className="step-list" aria-label="Steps">
          {drafts.map((d, i) => (
            <StepRow
              key={i}
              index={i}
              draft={d}
              at={spots[i]}
              error={wrongStep === i ? problem!.message : null}
              disabled={locked}
              onChange={(next) => setDrafts(drafts.map((x, j) => (j === i ? next : x)))}
              onRemove={() => setDrafts(drafts.filter((_, j) => j !== i))}
            />
          ))}
        </ol>
        {addable.length > 0 && (
          <div className="step-add" role="group" aria-label="Add a step">
            {addable.map((kind) => (
              <button key={kind} type="button" className="chip" disabled={locked} onClick={() => setDrafts(append(start, drafts, kind))}>
                <Plus size={13} /> {KINDS[kind].title}
              </button>
            ))}
          </div>
        )}

        <button type="button" className="btn btn-primary swap-cta" disabled={button.off} onClick={button.onClick}>
          {(flow.busy || loading) && <Loader2 size={14} className="animate-spin" />}
          {button.text}
        </button>
        {(wallet.error || stellar.error) && <p className="swap-note pf-down">{wallet.error ?? stellar.error}</p>}
        <details className="route-why">
          <summary>How this works</summary>
          <p>
            Steps on one network happen together in one transaction: all of them or none. Between networks the money goes to your own address, and you sign again there. You can close the page in between and continue later.
            The basket steps buy test stocks straight into your wallet, not a published bag. Test networks only: this money has no value.
          </p>
        </details>
      </div>

      <div role="region" className="create3-card" aria-label="What you get">
        <div className="create3-card-head">
          <h2>{open || done ? 'Progress' : 'What you get'}</h2>
        </div>
        <div role="status" aria-live="polite">
          {flow.step && (
            <p className="swap-note">
              <Loader2 size={14} className="animate-spin" style={{ display: 'inline', verticalAlign: '-2px' }} /> {flow.step}
            </p>
          )}
          {flow.error && <p className="swap-note pf-down">{flow.error}</p>}
          {done && !open && (
            <p className="swap-note pf-up">
              {done.flow.paused
                ? 'The money came back to your own address, so the steps stopped there.'
                : `All steps are done.${done.flow.money ? ` ${showToken(done.flow.money.network, done.flow.money.token, done.flow.money.amount)} is left in your wallet.` : ''}`}
            </p>
          )}
        </div>
        {open && !flow.busy && (
          <div className="transfer-saved">
            <b>
              {open.flow.next} of {open.flow.steps.length} steps are done.
            </b>
            <p>
              {open.sent
                ? 'The last transaction was sent and is waiting to be confirmed.'
                : open.flow.transfer
                  ? `The money is on its way to ${networkName(open.flow.transfer.to)}.`
                  : open.flow.money && `${showToken(open.flow.money.network, open.flow.money.token, open.flow.money.amount)} is at your own address on ${networkName(open.flow.money.network)}.`}
            </p>
            <div className="swap-actions">
              <button type="button" className="btn btn-primary" onClick={() => void flow.resume()}>
                Continue
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                title="Drops the steps that are left. What was already sent is not cancelled."
                onClick={() =>
                  (!(open.sent || open.flow.transfer) || window.confirm('Remove it from this screen? What was sent is not cancelled. Keep its transaction link if the money has not arrived yet.')) && flow.forget()
                }
              >
                Stop here
              </button>
            </div>
          </div>
        )}
        {log.length > 0 && (
          <ul className="step-log">
            {log.map((l) => (
              <li key={l.hash}>
                <span>
                  {l.text}, {networkName(l.network)}
                </span>
                <a href={txLink(l.network, l.hash)} target="_blank" rel="noreferrer">
                  View →
                </a>
              </li>
            ))}
          </ul>
        )}
        {!open &&
          !flow.busy &&
          (error ? (
            <p role="alert" className="swap-note pf-down">
              {error}
            </p>
          ) : loading ? (
            <p className="swap-empty">Pricing every step and trying it on the network. Nothing is signed.</p>
          ) : quote ? (
            <>
              <ul className="step-out">
                {outcome(quote).map((r) => (
                  <li key={r.key}>
                    <b className="mono">{r.what}</b>
                    <small>{r.where}</small>
                  </li>
                ))}
              </ul>
              <dl className="purchase-summary" style={{ marginTop: 14, marginBottom: 0 }}>
                <div>
                  <dt>Signatures</dt>
                  <dd>{quote.signatures}</dd>
                </div>
                {bridges.map((r, i) => (
                  <div key={i}>
                    <dt>
                      To {networkName(r.legs[0].to)} with {r.legs[0].bridge}
                    </dt>
                    <dd>
                      {showCost(r.costBps)}, {showSeconds(r.seconds)}
                    </dd>
                  </div>
                ))}
                {impact > 0 && (
                  <div>
                    <dt>Largest loss in one swap</dt>
                    <dd>{showCost(impact)}</dd>
                  </div>
                )}
              </dl>
              {later.length > 0 && <p className="swap-note move-warn">You also sign on {later.map(networkName).join(' and ')}. Keep a little ETH there for the network fee.</p>}
              <p className="swap-note">Expected amounts. A step does not go through if it would give over 1% less.</p>
            </>
          ) : (
            !done && <p className="swap-empty">{needsEvm || needsStellar ? 'Connect your wallet and type an amount. What you end up with appears here.' : 'Type an amount. What you end up with appears here, before you sign anything.'}</p>
          ))}
      </div>
    </div>
  );
}
