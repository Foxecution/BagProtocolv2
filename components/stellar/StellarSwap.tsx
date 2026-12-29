'use client';

import { useState } from 'react';
import { ArrowDown, Loader2, X } from 'lucide-react';
import { parseUnits, type QuotedLeg } from '@bagprotocol/stellar';
import { AssetIcon } from '@/components/create/AssetIcon';
import { STELLAR, STELLAR_CASH, STELLAR_NATIVE, stellarSymbol, type StellarToken } from '@/lib/config/stellar';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { useStellarBalances } from '@/lib/stellar/use-balances';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { bpsToPercent, equalWeightsBps, setWeightKeepingTotal } from '@/lib/weight-input';
import { ActionNote } from './ActionNote';

// Swap on Stellar: one payment into several tokens, or several tokens into one, in one composer transaction and one
// signature. Same layout as components/swap/SwapCard.tsx.

const TOKENS: StellarToken[] = [...STELLAR.tokens, STELLAR_NATIVE];
const ADDRESSES = TOKENS.map((t) => t.address);
const MONEY = [STELLAR_CASH, STELLAR_NATIVE];
/** Several legs can go through the same pool, and each moves the next one's price. */
const SLIPPAGE_BPS = 100;
/** Stellar accounts must keep a small XLM reserve, and fees are paid in XLM. */
const RESERVE = parseUnits('5');

/** Splits by weight; the rounding dust goes to the last part. */
export function splitAmount(amount: bigint, weights: number[]): bigint[] {
  let left = amount;
  return weights.map((w, i) => {
    const part = i === weights.length - 1 ? left : (amount * BigInt(w)) / 10_000n;
    left -= part;
    return part;
  });
}

function toUnits(text: string): bigint | null {
  try {
    const units = parseUnits(text);
    return units > 0n ? units : null;
  } catch {
    return null;
  }
}

export function StellarSwap() {
  const { signer, connect, isConnecting, error: walletError } = useStellarWallet();
  const { status, busy, run } = useStellarAction();
  const { balances, refresh } = useStellarBalances(signer?.address, ADDRESSES);
  const [mode, setMode] = useState<'buy' | 'sell'>('buy');
  const [money, setMoney] = useState<StellarToken>(STELLAR_CASH);
  const [amount, setAmount] = useState('10');
  const [picked, setPicked] = useState<string[]>([]);
  const [weights, setWeights] = useState<number[]>([]);
  const [shares, setShares] = useState<Record<string, number>>({});
  const [round, setRound] = useState(0);
  // The token list is open until the user is done with it.
  const [picking, setPicking] = useState(true);

  const spendable = (token: string): bigint => {
    const held = balances.get(token) ?? 0n;
    return token === STELLAR_NATIVE.address ? (held > RESERVE ? held - RESERVE : 0n) : held;
  };
  const choices = TOKENS.filter((t) => t.address !== money.address && (mode === 'buy' || spendable(t.address) > 0n));
  const list = picked.filter((a) => choices.some((t) => t.address === a));
  const split = weights.length === list.length ? weights : equalWeightsBps(list.length);

  const units = toUnits(amount);
  const requests =
    mode === 'buy'
      ? units === null
        ? []
        : splitAmount(units, split).map((amountIn, i) => ({ tokenIn: money.address, tokenOut: list[i], amountIn }))
      : list.map((a) => ({ tokenIn: a, tokenOut: money.address, amountIn: (spendable(a) * BigInt(shares[a] ?? 100)) / 100n }));
  const blocker = list.length === 0 ? (mode === 'buy' ? 'Pick tokens to buy' : 'Pick tokens to sell') : mode === 'buy' && units === null ? 'Enter an amount' : requests.some((r) => r.amountIn <= 0n) ? 'Each token needs a share above 0%' : null;
  const key = blocker ? null : requests.map((r) => `${r.tokenIn}>${r.tokenOut}:${r.amountIn}`).join();
  const { quote, error, loading } = useQuote<QuotedLeg[]>(key, () => Promise.all(requests.map((r) => bagClient.quoteSwap(r, { slippageBps: SLIPPAGE_BPS }))), round);

  const pick = (next: string[]) => {
    setPicked(next);
    setWeights(equalWeightsBps(next.length));
  };
  const switchMode = (m: 'buy' | 'sell') => {
    setMode(m);
    pick([]);
  };
  const legFor = (address: string) => quote?.find((l) => (mode === 'buy' ? l.path[l.path.length - 1] : l.path[0]) === address);
  const received = quote?.reduce((t, l) => t + l.expectedOut, 0n);
  const impact = Math.max(0, ...(quote?.map((l) => l.priceImpactBps) ?? []));

  const swap = async () => {
    if (!signer) return void connect();
    if (!quote) return;
    await run('Confirm the swap in your wallet…', async () => {
      if (mode === 'buy' && units !== null && spendable(money.address) < units) {
        throw new Error(`You do not have enough ${money.symbol}${money === STELLAR_NATIVE ? `. About ${showUnits(RESERVE)} XLM has to stay for fees and the account reserve` : ''}.`);
      }
      const { hash, value } = await bagClient.compose(quote, signer);
      await refresh();
      return {
        message:
          mode === 'buy'
            ? `You received ${quote.map((l, i) => `${showUnits(value[i])} ${stellarSymbol(l.path[l.path.length - 1])}`).join(', ')}.`
            : `You received ${showUnits(value.reduce((t, v) => t + v, 0n))} ${money.symbol}.`,
        hash,
      };
    });
    setRound((n) => n + 1);
  };

  const moneyPill = (
    <select className="oct-money" aria-label={mode === 'buy' ? 'Pay with' : 'Receive'} value={money.address} disabled={busy} onChange={(e) => {
      setMoney(MONEY.find((m) => m.address === e.target.value)!);
      pick(list.filter((a) => a !== e.target.value));
    }}>
      {MONEY.map((m) => (
        <option key={m.address} value={m.address}>{m.symbol}</option>
      ))}
    </select>
  );

  const rows =
    list.length === 0 ? null : (
      <ul className="swap-rows">
        {list.map((address, i) => {
          const leg = legFor(address);
          const symbol = stellarSymbol(address);
          return (
            <li key={address} className="swap-row swap-row-col">
              <div className="swap-row-top">
                <div className="swap-row-main">
                  <span className="swap-row-sym">{symbol}</span>
                  <span className="swap-row-sub">{mode === 'buy' ? `${bpsToPercent(split[i])}% of the spend` : `${showUnits(requests[i].amountIn)} of ${showUnits(spendable(address))}`}</span>
                </div>
                {leg && <span className="swap-row-out mono">≈ {showUnits(leg.expectedOut)}</span>}
                <button type="button" className="swap-row-remove" aria-label={`Remove ${symbol}`} disabled={busy} onClick={() => pick(list.filter((a) => a !== address))}>
                  <X size={14} />
                </button>
              </div>
              {mode === 'sell' ? (
                <div className="swap-shares" role="group" aria-label={`Share of ${symbol} to sell`}>
                  {[25, 50, 75, 100].map((p) => (
                    <button key={p} type="button" aria-pressed={(shares[address] ?? 100) === p} className={(shares[address] ?? 100) === p ? 'active' : ''} disabled={busy} onClick={() => setShares((s) => ({ ...s, [address]: p }))}>
                      {p === 100 ? 'All' : `${p}%`}
                    </button>
                  ))}
                </div>
              ) : (
                list.length > 1 && (
                  <input type="range" className="swap-weight" min={0} max={10000} step={100} value={split[i]} aria-label={`${symbol} share of the spend`} disabled={busy} onChange={(e) => setWeights(setWeightKeepingTotal(split, i, Number(e.target.value)))} />
                )
              )}
            </li>
          );
        })}
      </ul>
    );

  const chooser =
    picking || list.length === 0 ? (
      <div role="region" className="swap-choose" aria-label={mode === 'buy' ? 'Tokens to buy' : 'Your tokens'}>
        <div className="create3-card-head">
          <h2>{mode === 'buy' ? 'Tokens' : 'Your wallet'}</h2>
          {list.length > 0 && (
            <button type="button" className="link-button" onClick={() => setPicking(false)}>
              Done
            </button>
          )}
        </div>
        {choices.length === 0 ? (
          <p className="swap-empty">{signer ? 'Nothing to sell in this wallet.' : 'Connect your Stellar wallet to see what you can sell.'}</p>
        ) : (
          <ul className="swap-picker-list swap3-list">
            {choices.map((t) => {
              const on = list.includes(t.address);
              const held = balances.get(t.address);
              return (
                <li key={t.address}>
                  <button type="button" className={on ? 'swap-pick active' : 'swap-pick'} aria-pressed={on} disabled={busy} onClick={() => pick(on ? list.filter((a) => a !== t.address) : [...list, t.address])}>
                    <AssetIcon asset={t} />
                    <span className="swap-row-main">
                      <span className="swap-row-sym">{t.symbol}</span>
                      <span className="swap-row-sub">{t.name}</span>
                    </span>
                    {held != null && <span className="mono swap-row-out">{showUnits(held, 2)}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    ) : (
      <button type="button" className="swap-add" disabled={busy} onClick={() => setPicking(true)}>
        + Add or change tokens
      </button>
    );

  const balance = balances.get(money.address);
  return (
    <div className="swap3">
      <div className="swap3-head">
        <div className="swap-modes" role="tablist" aria-label="Mode">
          {(['buy', 'sell'] as const).map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? 'swap-mode-tab active' : 'swap-mode-tab'} disabled={busy} onClick={() => switchMode(m)}>
              {m === 'buy' ? 'Buy' : 'Sell'}
            </button>
          ))}
        </div>
      </div>
      <div className="create3-card swap-one">
        <div role="region" aria-label="Your swap">
          <div className="swap-box">
            <div className="swap-box-label">
              <span>You pay</span>
              {mode === 'buy' && balance != null && (
                <span className="mono">
                  Balance {showUnits(balance, 2)} {money.symbol}
                </span>
              )}
            </div>
            {mode === 'buy' ? (
              <div className="swap-amount-row">
                <input className="swap-amount mono" inputMode="decimal" aria-label={`Amount in ${money.symbol}`} value={amount} disabled={busy} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
                {moneyPill}
              </div>
            ) : (
              <>
                {rows}
                {chooser}
              </>
            )}
          </div>
          <div className="swap-arrow" aria-hidden="true">
            <ArrowDown size={16} />
          </div>
          <div className="swap-box">
            <div className="swap-box-label">
              <span>You receive</span>
            </div>
            {mode === 'buy' ? (
              <>
                {rows}
                {chooser}
              </>
            ) : (
              <div className="swap-amount-row">
                <span className="swap-amount mono" aria-live="polite">{received === undefined ? '—' : showUnits(received)}</span>
                {moneyPill}
              </div>
            )}
          </div>
        </div>

        <div role="region" className="swap3-summary" aria-label="Summary">
          <dl className="swap3-kv" hidden={!quote}>
            <div>
              <dt>Route</dt>
              <dd>{quote ? STELLAR.venue.name : '—'}</dd>
            </div>
            <div>
              <dt>Price impact</dt>
              <dd>{quote ? `${(impact / 100).toFixed(2)}%` : '—'}</dd>
            </div>
            {quote?.map((l) => (
              <div key={l.path.join()}>
                <dt>
                  At least, {mode === 'buy' ? 'for' : 'from'} {showUnits(l.amountIn)} {stellarSymbol(l.path[0])}
                </dt>
                <dd>
                  {showUnits(l.minOut)} {stellarSymbol(l.path[l.path.length - 1])}
                </dd>
              </div>
            ))}
          </dl>
          {error && <p role="alert" className="pf-note pf-down">{error}</p>}
          <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || (!!signer && !quote)} onClick={() => void swap()}>
            {(busy || loading || isConnecting) && <Loader2 size={14} className="animate-spin" />}
            {!signer ? 'Connect Stellar wallet' : (blocker ?? (loading ? 'Finding the best route…' : mode === 'buy' ? 'Buy' : 'Sell'))}
          </button>
          {walletError && !signer && <p role="alert" className="pf-note pf-down">{walletError}</p>}
          <ActionNote status={status} />
          <p className="create3-note">If any token misses its minimum, nothing is swapped. Test tokens have no value.</p>
        </div>
      </div>
    </div>
  );
}
