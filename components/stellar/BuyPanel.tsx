'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { parseUnits, type BagQuote } from '@bagprotocol/stellar';
import { TransferNote } from '@/components/swap/TransferNote';
import { useAssetBalance } from '@/hooks/use-asset-balance';
import { useTransfer } from '@/hooks/use-transfer';
import type { Asset } from '@/lib/bridge-router';
import { assetDecimals, showAsset, showCost, showSeconds } from '@/lib/bridge-router/assets';
import { planStellarBasket, type StellarAsk, type StellarPlan } from '@/lib/bridge-router/stellar-basket';
import type { TransferEnd } from '@/lib/bridge-router/transfer';
import { networkName } from '@/lib/config/networks';
import { STELLAR, STELLAR_CASH, stellarBagId, stellarSymbol } from '@/lib/config/stellar';
import { parseDecimalToRaw } from '@/lib/format';
import type { PaidOn } from '@/lib/stellar/arrival';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';
import { ActionNote } from './ActionNote';

// Buying a Bag on Stellar: with the test dollar on Stellar in one signature, or with USDC or ETH on Base or Arbitrum,
// where everything is confirmed on the paying network and BAG finishes the purchase on Stellar.

const cash = STELLAR_CASH;

interface Source {
  network: PaidOn;
  asset: Asset;
}
const SOURCES: Source[] = [
  { network: 'base', asset: 'stable' },
  { network: 'arbitrum', asset: 'stable' },
  { network: 'base', asset: 'eth' },
  { network: 'arbitrum', asset: 'eth' },
];
const START = { stable: '1', eth: '0.0005' };

export function BuyPanel({ bag, balances, onTraded }: { bag: StellarBagRecord; balances: ReadonlyMap<string, bigint | null>; onTraded: () => Promise<void> }) {
  const stellar = useStellarWallet();
  const { signer, connect } = stellar;
  const evm = useWallet();
  const action = useStellarAction();
  const transfer = useTransfer();
  const [source, setSource] = useState<Source | null>(null);
  const [amount, setAmount] = useState('100');
  const [round, setRound] = useState(0);

  const payer = evm.isConnected ? evm.walletAddress : null;
  const held = useAssetBalance(source?.network ?? 'base', source?.asset ?? 'stable', source ? payer : null, undefined);
  const raw = source ? parseDecimalToRaw(amount, assetDecimals(source.network, source.asset)) : null;
  const tooMuch = !!source && raw !== null && held.usable !== null && BigInt(raw) > held.usable;
  const busy = action.busy || transfer.busy;

  const here = useQuote<BagQuote>(source ? null : `${bag.id}:${amount}`, () => bagClient.quoteBag(bag.id, cash.address, parseUnits(amount)), round);
  const ask: StellarAsk | null =
    source && payer && signer && raw !== null && BigInt(raw) > 0n ? { bagId: stellarBagId(bag.id), from: { ...source, amountRaw: raw }, payer, owner: signer.address } : null;
  // One payment at a time: another is not offered while the last is on its way.
  const far = useQuote<StellarPlan | null>(ask && !tooMuch && !busy && !transfer.saved ? JSON.stringify(ask) : null, () => planStellarBasket(ask!), round);
  const plan = source ? far.quote : null;
  const quote = source ? plan?.quote : here.quote;
  const { error, loading } = source ? far : here;
  const impact = Math.max(0, ...(quote?.positions.map((p) => p.leg?.priceImpactBps ?? 0) ?? []));
  const balance = balances.get(cash.address);

  const choose = (next: Source | null) => {
    setSource(next);
    setAmount(next ? START[next.asset] : '100');
    transfer.clear();
  };

  const buyHere = async () => {
    if (!signer || !here.quote) return;
    const order = here.quote;
    await action.run('Confirm the purchase in your wallet…', async () => {
      if ((await bagClient.balance(cash.address, signer.address)) < order.amountIn) throw new Error(`You do not have enough ${cash.symbol}. Get some for free below.`);
      const { hash, value } = await bagClient.buyBag(order, signer);
      await onTraded();
      return { message: `Bought ${order.positions.map((p, i) => `${showUnits(value[i])} ${stellarSymbol(p.token)}`).join(', ')}.`, hash };
    });
    setRound((n) => n + 1);
  };

  const act = async (job: () => Promise<TransferEnd | null>) => {
    const end = await job();
    held.refetch();
    if (end) await onTraded();
    setRound((n) => n + 1);
  };

  const press = () => {
    if (!signer) return void connect();
    if (!source) return void buyHere();
    if (!payer) return void evm.connect();
    if (ask && plan) void act(() => transfer.buyOnStellar(ask, plan));
  };

  const faucet = async () => {
    if (!signer) return void connect();
    await action.run('Confirm the faucet in your wallet…', async () => {
      const { hash } = await bagClient.claimFaucet(cash.address, signer);
      await onTraded();
      return { message: `1,000 ${cash.symbol} added.`, hash };
    });
  };

  const symbol = source ? (source.asset === 'eth' ? 'ETH' : 'USDC') : cash.symbol;
  const ready = !!signer && (!source || !!payer);
  const label = !signer ? 'Connect Stellar wallet' : !source ? 'Buy' : payer ? `Buy from ${networkName(source.network)}` : `Connect ${networkName(source.network)} wallet`;

  return (
    <div>
      <div className="invest-presets" role="group" aria-label="Pay with" style={{ marginBottom: 14 }}>
        {[null, ...SOURCES].map((s) => {
          const active = s?.network === source?.network && s?.asset === source?.asset;
          return (
            <button key={s ? `${s.network}:${s.asset}` : 'stellar'} type="button" aria-pressed={active} disabled={busy} className={`invest-preset ${active ? 'active' : ''}`} onClick={() => choose(s)}>
              {s ? `${s.asset === 'eth' ? 'ETH' : 'USDC'} on ${networkName(s.network)}` : `${cash.symbol} on Stellar`}
            </button>
          );
        })}
      </div>
      <div className="swap-box">
        <div className="swap-box-label">
          <span>You pay</span>
          {!source && signer && (
            <span className="mono swap-balance">
              {balance != null && `Balance ${showUnits(balance, 2)} ${cash.symbol}`}
              <button type="button" className="link-button" disabled={busy} onClick={() => void faucet()}>
                Get 1,000 free
              </button>
            </span>
          )}
          {source && payer && held.usable !== null && <span className="mono swap-balance">Balance {showAsset(source.network, source.asset, `${held.usable}`)}</span>}
        </div>
        <div className="swap-amount-row">
          <input
            className="swap-amount mono"
            inputMode="decimal"
            aria-label={`Amount in ${symbol}`}
            value={amount}
            disabled={busy}
            onChange={(e) => setAmount(e.target.value.replace(',', '.'))}
          />
          <b>{symbol}</b>
        </div>
      </div>

      {tooMuch && <p role="alert" className="pf-note pf-down">You do not have enough {symbol} on {networkName(source.network)}.</p>}
      {error && <p role="alert" className="pf-note pf-down">{error}</p>}
      {loading && <p className="pf-note">Finding the best routes…</p>}
      {source && ask && !loading && !error && far.quote === null && !tooMuch && !busy && !transfer.saved && <p className="pf-note">No bridge takes this amount right now. Try a larger one.</p>}
      {quote && (
        <>
          <table className="positions-table">
            <thead>
              <tr>
                <th>Asset</th>
                <th>Spend</th>
                <th>Expect</th>
                <th>At least</th>
              </tr>
            </thead>
            <tbody>
              {quote.positions.map((p) => (
                <tr key={p.token}>
                  <td>{stellarSymbol(p.token)}</td>
                  <td className="mono">{showUnits(p.amountIn)}</td>
                  <td className="mono">{showUnits(p.leg?.expectedOut ?? p.amountIn)}</td>
                  <td className="mono">{showUnits(p.leg?.minOut ?? p.amountIn)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="pf-note">
            Via {STELLAR.venue.name}. Highest price impact {(impact / 100).toFixed(2)}%.
          </p>
        </>
      )}
      {source && plan && (
        <>
          <p className="pf-note">
            Moving the money costs {showCost(plan.route.costBps)}, network fees included, with {plan.route.legs[0].bridge} and takes {showSeconds(plan.route.seconds)}. {plan.route.legs[0].calls.length} confirmations, all on {networkName(source.network)}.
          </p>
          {plan.dollars * 100n < plan.quote.amountIn * 95n && (
            <p className="pf-note pf-down">
              Baskets here are priced in {cash.symbol}, and the test pool only gives {showUnits(plan.dollars, 2)} {cash.symbol} for {showUnits(plan.quote.amountIn, 2)} USDC. Paying with {cash.symbol} on Stellar buys more.
            </p>
          )}
        </>
      )}

      <button
        type="button"
        className="btn btn-primary swap-cta"
        disabled={busy || stellar.isConnecting || (ready && (!quote || tooMuch || (!!source && !!transfer.saved)))}
        onClick={press}
      >
        {(busy || stellar.isConnecting) && <Loader2 size={14} className="animate-spin" />}
        {label}
      </button>
      {stellar.error && !signer && <p role="alert" className="pf-note pf-down">{stellar.error}</p>}
      <ActionNote status={action.status} />
      <TransferNote
        transfer={{
          ...transfer,
          resume: async () => (await act(transfer.resume), null),
          buyAgain: async () => (await act(transfer.buyAgain), null),
          moneyBack: async () => (await act(transfer.moneyBack), null),
        }}
      />
    </div>
  );
}
