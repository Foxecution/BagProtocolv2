'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { parseUnits, type Signer } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH, stellarSymbol } from '@/lib/config/stellar';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { bagClient, showUnits } from '@/lib/stellar/client';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';
import { getEthereumProvider } from '@/lib/wallet/eth-provider';
import { SOURCES, USDC, closePayment, collect, findArrival, leastArriving, openPayments, payFrom, type Payment, type Source } from '@/stellar/app/src/cross-pay';
import { ActionNote } from './ActionNote';

// Buying a Bag on Stellar: with the test dollar on Stellar in one signature, or with USDC on Base or Arbitrum. The
// second needs both wallets. No server is involved: the order travels inside Circle's transfer, so the payment's hash
// is enough to collect the Bag later or take a refund.

const cash = STELLAR_CASH;
/** The price can move while the money travels, so these orders accept 3% instead of 0.5%. */
const TRAVEL_SLIPPAGE_BPS = 300;
const POLL_MS = 5_000;
const POLLS = 24;

/** USDC has 6 decimals on the EVM chains, 7 on Stellar. */
function usdcAmount(text: string): bigint {
  const units = parseUnits(text);
  if (units % 10n !== 0n) throw new Error('USDC has at most 6 decimals.');
  return units / 10n;
}

export function BuyPanel({ bag, balances, onTraded }: { bag: StellarBagRecord; balances: ReadonlyMap<string, bigint | null>; onTraded: () => Promise<void> }) {
  const { signer, connect, isConnecting, error: walletError } = useStellarWallet();
  const evm = useWallet();
  const { status, busy, run, progress } = useStellarAction();
  const [source, setSource] = useState<Source | null>(null);
  const [amount, setAmount] = useState('100');
  const [round, setRound] = useState(0);
  const [payments, setPayments] = useState<Payment[]>([]);
  useEffect(() => setPayments(openPayments()), []);

  const { quote, error, loading } = useQuote(
    `${bag.id}:${source}:${amount}`,
    () =>
      source
        ? bagClient.quoteBag(bag.id, USDC, leastArriving(usdcAmount(amount)), { slippageBps: TRAVEL_SLIPPAGE_BPS })
        : bagClient.quoteBag(bag.id, cash.address, parseUnits(amount)),
    round
  );
  const impact = Math.max(0, ...(quote?.positions.map((p) => p.leg?.priceImpactBps ?? 0) ?? []));
  const balance = balances.get(cash.address);

  const choose = (next: Source | null) => {
    setSource(next);
    setAmount(next ? '0.1' : '100');
  };

  /** Waits for Circle to sign the transfer, then delivers it and buys the Bag (or pays it back). */
  const collectWhenReady = async (payment: Pick<Payment, 'source' | 'hash'>, wallet: Signer, refund = false) => {
    progress('Paid. Waiting for Circle to sign the transfer, usually under a minute. You can close this page and collect later.');
    setPayments(openPayments());
    let arrived = await findArrival(bagClient, payment);
    for (let i = 0; !arrived && i < POLLS; i++) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      arrived = await findArrival(bagClient, payment);
    }
    if (!arrived) return { message: 'The transfer is still on its way. Use Collect below in a few minutes.' };
    const { hash, received } = await collect(bagClient, arrived, wallet, refund, progress);
    closePayment(payment.hash);
    await onTraded();
    return { message: received ? "The bag you paid for is in the owner's Stellar wallet." : "The USDC was refunded to the owner's Stellar wallet.", hash };
  };

  const buy = async () => {
    if (!signer) return void connect();
    if (!quote) return;
    if (!source) {
      await run('Confirm the purchase in your wallet…', async () => {
        if ((await bagClient.balance(cash.address, signer.address)) < quote.amountIn) throw new Error(`You do not have enough ${cash.symbol}. Get some for free below.`);
        const { hash, value } = await bagClient.buyBag(quote, signer);
        await onTraded();
        return { message: `Bought ${quote.positions.map((p, i) => `${showUnits(value[i])} ${stellarSymbol(p.token)}`).join(', ')}.`, hash };
      });
    } else {
      const provider = evm.isConnected ? getEthereumProvider() : null;
      if (!provider) return void evm.connect();
      const from = SOURCES[source].chain.name;
      await run(`Confirm in your ${from} wallet…`, async () => {
        const hash = await payFrom(source, bagClient, quote, bag.name, usdcAmount(amount), signer.address, progress, provider);
        return collectWhenReady({ source, hash }, signer);
      });
      setPayments(openPayments());
    }
    setRound((n) => n + 1);
  };

  const finish = async (payment: Payment, refund: boolean) => {
    const wallet = signer ?? (await connect());
    if (!wallet) return;
    await run('Looking for your payment…', () => collectWhenReady(payment, wallet, refund));
    setPayments(openPayments());
  };

  const faucet = async () => {
    if (!signer) return void connect();
    await run('Confirm the faucet in your wallet…', async () => {
      const { hash } = await bagClient.claimFaucet(cash.address, signer);
      await onTraded();
      return { message: `1,000 ${cash.symbol} added.`, hash };
    });
  };

  const label = !signer ? 'Connect Stellar wallet' : source ? (evm.isConnected ? `Pay on ${SOURCES[source].chain.name}` : `Connect ${SOURCES[source].chain.name} wallet`) : 'Buy';

  return (
    <div>
      <div className="invest-presets" role="group" aria-label="Pay with" style={{ marginBottom: 14 }}>
        {[null, ...(Object.keys(SOURCES) as Source[])].map((s) => (
          <button key={s ?? 'stellar'} type="button" aria-pressed={source === s} disabled={busy} className={`invest-preset ${source === s ? 'active' : ''}`} onClick={() => choose(s)}>
            {s ? `USDC on ${SOURCES[s].chain.name}` : `${cash.symbol} on Stellar`}
          </button>
        ))}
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
        </div>
        <div className="swap-amount-row">
          <input
            className="swap-amount mono"
            inputMode="decimal"
            aria-label={`Amount in ${source ? 'USDC' : cash.symbol}`}
            value={amount}
            disabled={busy}
            onChange={(e) => setAmount(e.target.value.replace(',', '.'))}
          />
          <b>{source ? 'USDC' : cash.symbol}</b>
        </div>
      </div>

      {error && <p role="alert" className="pf-note pf-down">{error}</p>}
      {loading && <p className="pf-note">Finding the best routes…</p>}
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
            {source && ` Up to 1% goes to Circle for the transfer. You confirm twice on ${SOURCES[source].chain.name} and twice on Stellar.`}
          </p>
        </>
      )}

      <button type="button" className="btn btn-primary swap-cta" disabled={busy || isConnecting || (!!signer && !quote)} onClick={() => void buy()}>
        {(busy || isConnecting) && <Loader2 size={14} className="animate-spin" />}
        {label}
      </button>
      {walletError && !signer && <p role="alert" className="pf-note pf-down">{walletError}</p>}
      <ActionNote status={status} />

      {payments.length > 0 && (
        <div className="create3-section" style={{ marginTop: 18 }}>
          <span className="lbl">Payments from other networks</span>
          {payments.map((p) => (
            <PaymentRow key={p.hash} payment={p} busy={busy} onFinish={finish} onRemoved={() => setPayments(openPayments())} />
          ))}
        </div>
      )}
    </div>
  );
}

function PaymentRow({ payment, busy, onFinish, onRemoved }: { payment: Payment; busy: boolean; onFinish: (p: Payment, refund: boolean) => Promise<void>; onRemoved: () => void }) {
  const [removing, setRemoving] = useState(false);
  const { chain, explorer } = SOURCES[payment.source];
  return (
    <div className="oct-arm" style={{ flexWrap: 'wrap' }}>
      <div>
        {payment.amount} USDC on {chain.name} for {payment.bag}{' '}
        <a className="pf-link" href={`${explorer}/tx/${payment.hash}`} target="_blank" rel="noreferrer">View payment</a>
        {removing && (
          <div className="pf-warn" style={{ overflowWrap: 'anywhere' }}>
            This hash is the only way to collect the bag. Keep it if you have not received it: {payment.hash}
          </div>
        )}
      </div>
      <div className="swap-actions" style={{ marginTop: 0 }}>
        {removing ? (
          <>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => {
                closePayment(payment.hash);
                onRemoved();
              }}
            >
              Remove for good
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setRemoving(false)}>Keep</button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onFinish(payment, false)}>Collect</button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void onFinish(payment, true)}>Refund</button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setRemoving(true)}>Remove</button>
          </>
        )}
      </div>
    </div>
  );
}
