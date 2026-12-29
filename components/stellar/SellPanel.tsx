'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { QuotedLeg } from '@bagprotocol/stellar';
import { STELLAR_CASH, stellarSymbol } from '@/lib/config/stellar';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { ActionNote } from './ActionNote';

const cash = STELLAR_CASH;
const SHARES = [25, 50, 75, 100] as const;
const sum = (legs: QuotedLeg[], pick: (l: QuotedLeg) => bigint) => legs.reduce((t, l) => t + pick(l), 0n);

/**
 * Sells the Bag's assets for the test dollar in one transaction. The chain does not record which Bag a token in the
 * wallet came from, so this sells a share of what the wallet holds of each asset, and says so.
 */
export function SellPanel({ bag, balances, onTraded }: { bag: StellarBagRecord; balances: ReadonlyMap<string, bigint | null>; onTraded: () => Promise<void> }) {
  const { signer, connect, isConnecting, error: walletError } = useStellarWallet();
  const { status, busy, run } = useStellarAction();
  const [share, setShare] = useState<number>(100);
  const [round, setRound] = useState(0);

  const assets = bag.assets.filter((a) => a.token !== cash.address);
  const unread = assets.some((a) => balances.get(a.token) == null);
  const sales = assets
    .map((a) => ({ token: a.token, amountIn: ((balances.get(a.token) ?? 0n) * BigInt(share)) / 100n }))
    .filter((s) => s.amountIn > 0n);
  const key = signer && !unread && sales.length ? sales.map((s) => `${s.token}:${s.amountIn}`).join() : null;
  const { quote, error, loading } = useQuote(key, () => Promise.all(sales.map((s) => bagClient.quoteSwap({ tokenIn: s.token, tokenOut: cash.address, amountIn: s.amountIn }))), round);

  const sell = async () => {
    if (!signer) return void connect();
    if (!quote) return;
    await run('Confirm the sale in your wallet…', async () => {
      const { hash, value } = await bagClient.compose(quote, signer);
      await onTraded();
      return { message: `Sold for ${showUnits(value.reduce((t, v) => t + v, 0n), 2)} ${cash.symbol}.`, hash };
    });
    setRound((n) => n + 1);
  };

  return (
    <div>
      <div className="swap-shares" role="group" aria-label="Share to sell">
        {SHARES.map((s) => (
          <button key={s} type="button" aria-pressed={share === s} className={share === s ? 'active' : ''} disabled={busy} onClick={() => setShare(s)}>
            {s === 100 ? 'All' : `${s}%`}
          </button>
        ))}
      </div>
      {signer && balances.size > 0 && unread && <p role="alert" className="pf-note pf-down">Your balances could not be read right now, so there is nothing safe to sell. Reload to try again.</p>}
      {signer && !unread && sales.length === 0 && <p className="pf-note">Your wallet holds none of this bag&apos;s assets.</p>}
      {error && <p role="alert" className="pf-note pf-down">{error}</p>}
      {loading && <p className="pf-note">Finding the best routes…</p>}
      {quote && (
        <table className="positions-table">
          <thead>
            <tr>
              <th>Sell</th>
              <th>Expect</th>
              <th>At least</th>
            </tr>
          </thead>
          <tbody>
            {quote.map((leg) => (
              <tr key={leg.path[0]}>
                <td className="mono">
                  {showUnits(leg.amountIn)} {stellarSymbol(leg.path[0])}
                </td>
                <td className="mono">{showUnits(leg.expectedOut)}</td>
                <td className="mono">{showUnits(leg.minOut)}</td>
              </tr>
            ))}
            <tr>
              <td>You receive ({cash.symbol})</td>
              <td className="mono">{showUnits(sum(quote, (l) => l.expectedOut), 2)}</td>
              <td className="mono">{showUnits(sum(quote, (l) => l.minOut), 2)}</td>
            </tr>
          </tbody>
        </table>
      )}
      <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || (!!signer && !quote)} onClick={() => void sell()}>
        {(busy || isConnecting) && <Loader2 size={14} className="animate-spin" />}
        {signer ? `Sell for ${cash.symbol}` : 'Connect Stellar wallet'}
      </button>
      {walletError && !signer && <p role="alert" className="pf-note pf-down">{walletError}</p>}
      <ActionNote status={status} />
      <p className="pf-note">
        This sells from everything your wallet holds of these assets, also what you bought through another bag or an Octopus strategy.
      </p>
    </div>
  );
}
