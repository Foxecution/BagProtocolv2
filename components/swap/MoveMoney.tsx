'use client';

import { useState } from 'react';
import { ArrowDown, Loader2 } from 'lucide-react';
import { NETWORKS, quote as findRoutes, type Asset, type NetworkId, type QuoteRequest, type QuoteResult } from '@/lib/bridge-router';
import { assetDecimals, assetSymbol, showAsset, showCost, showSeconds } from '@/lib/bridge-router/assets';
import { networkName } from '@/lib/config/networks';
import { formatRawAmount, parseDecimalToRaw, rawToPlainDecimal } from '@/lib/format';
import { useAssetBalance } from '@/hooks/use-asset-balance';
import { useTransfer } from '@/hooks/use-transfer';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { useWallet } from '@/lib/wallet-context';
import { RouteList } from './RouteList';
import { TransferNote } from './TransferNote';

// Moves money between the four networks: the user types an amount, the bridge router (lib/bridge-router) compares the
// ways and the best one is picked already. docs/BRIDGE_ROUTER.md.

export type Side = { network: NetworkId; asset: Asset };

const assetsOn = (network: NetworkId): Asset[] => (network === 'stellar' ? ['stable'] : ['stable', 'eth']);
const settle = (side: Side): Side => (assetsOn(side.network).includes(side.asset) ? side : { ...side, asset: 'stable' });

export function SidePicker({ label, side, disabled, onChange }: { label: string; side: Side; disabled: boolean; onChange: (side: Side) => void }) {
  return (
    <span className="side-picker">
      <select aria-label={`${label}: token`} value={side.asset} disabled={disabled} onChange={(e) => onChange({ ...side, asset: e.target.value as Asset })}>
        {assetsOn(side.network).map((a) => (
          <option key={a} value={a}>
            {assetSymbol(side.network, a)}
          </option>
        ))}
      </select>
      <select aria-label={`${label}: network`} value={side.network} disabled={disabled} onChange={(e) => onChange(settle({ ...side, network: e.target.value as NetworkId }))}>
        {NETWORKS.map((n) => (
          <option key={n} value={n}>
            {networkName(n)}
          </option>
        ))}
      </select>
    </span>
  );
}

export function MoveMoney() {
  const wallet = useWallet();
  const stellar = useStellarWallet();
  const transfer = useTransfer();
  const [from, setFrom] = useState<Side>({ network: 'base', asset: 'stable' });
  const [to, setTo] = useState<Side>({ network: 'arbitrum', asset: 'stable' });
  const [amount, setAmount] = useState('');
  const [expensive, setExpensive] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  const evmAddress = wallet.isConnected && wallet.walletAddress ? wallet.walletAddress : null;
  const addressOn = (n: NetworkId) => (n === 'stellar' ? stellar.signer?.address ?? null : evmAddress);
  const sender = addressOn(from.network);
  const recipient = addressOn(to.network);
  const balance = useAssetBalance(from.network, from.asset, evmAddress, stellar.signer?.address);
  // The last step is signed on the network the money arrives on, and paid there in its own coin.
  const arrivalGas = useAssetBalance(to.network === 'stellar' ? from.network : to.network, 'eth', evmAddress, undefined);

  // Both sides on one network is a swap, not a transfer: the other side moves out of the way.
  const changeFrom = (next: Side) => {
    if (next.network === to.network) setTo(settle({ ...to, network: from.network }));
    setFrom(next);
    setPicked(null);
  };
  const changeTo = (next: Side) => {
    if (next.network === from.network) setFrom(settle({ ...from, network: to.network }));
    setTo(next);
    setPicked(null);
  };

  const parsed = parseDecimalToRaw(amount.trim(), assetDecimals(from.network, from.asset));
  const amountRaw = parsed !== null && BigInt(parsed) > BigInt(0) ? parsed : null;
  const request: QuoteRequest | null =
    amountRaw && sender && recipient ? { from: { ...from, amountRaw }, to, sender, recipient, middle: (evmAddress ?? undefined) as QuoteRequest['middle'], allowExpensive: expensive } : null;
  const { quote: result, error, loading } = useQuote<QuoteResult>(request ? JSON.stringify(request) : null, () => findRoutes(request!), round);
  const route = result?.options.find((o) => o.id === picked) ?? result?.options[0] ?? null;
  const short = amountRaw !== null && balance.usable !== null && BigInt(amountRaw) > balance.usable;
  const tooExpensive = !expensive && !!result && result.options.length === 0 && result.unavailable.some((u) => /would lose/.test(u.reason));
  const noArrivalGas = to.network !== 'stellar' && !!route?.legs.some((l) => l.needsClaim) && arrivalGas.raw === BigInt(0);
  const locked = transfer.busy || transfer.saved !== null;

  const go = async () => {
    if (!request || !route) return;
    const done = await transfer.start(request, route);
    if (done) {
      setAmount('');
      setPicked(null);
    }
    balance.refetch();
    setRound((n) => n + 1);
  };

  const needsEvm = !evmAddress && (from.network !== 'stellar' || to.network !== 'stellar');
  const needsStellar = !stellar.signer && (from.network === 'stellar' || to.network === 'stellar');
  const button = needsEvm
    ? { text: wallet.isConnecting ? 'Connecting…' : 'Connect wallet', onClick: () => void wallet.connect(), off: wallet.isConnecting }
    : needsStellar
      ? { text: stellar.isConnecting ? 'Connecting…' : 'Connect Stellar wallet', onClick: () => void stellar.connect(), off: stellar.isConnecting }
      : {
          text: transfer.busy
            ? 'Moving…'
            : transfer.saved
              ? 'Finish the open transfer first'
              : !amountRaw
                ? 'Enter an amount'
                : short
                  ? `Not enough ${assetSymbol(from.network, from.asset)}`
                : loading
                  ? 'Comparing routes…'
                  : route
                    ? `Move to ${networkName(to.network)}`
                    : 'No route right now',
          onClick: () => void go(),
          off: locked || !amountRaw || short || loading || !route,
        };

  return (
    <div className="move-grid">
      <div role="region" className="create3-card" aria-label="Move money">
        <div>
        <div className="swap-box">
          <div className="swap-box-label">
            <span>From</span>
            {balance.raw !== null && (
              <span className="mono swap-balance">
                Balance {formatRawAmount(`${balance.raw}`, assetDecimals(from.network, from.asset), { maxFractionDigits: from.asset === 'eth' ? 5 : 2 })}{' '}
                <button type="button" className="link-button" disabled={locked || !balance.usable} onClick={() => setAmount(rawToPlainDecimal(balance.usable!, assetDecimals(from.network, from.asset)))}>
                  MAX
                </button>
              </span>
            )}
          </div>
          <div className="swap-amount-row move-row">
            <input className="swap-amount mono" inputMode="decimal" placeholder="0" aria-label="Amount to move" value={amount} disabled={locked} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
            <SidePicker label="From" side={from} disabled={locked} onChange={changeFrom} />
          </div>
        </div>
        <button
          type="button"
          className="swap-arrow"
          aria-label="Switch direction"
          disabled={locked}
          onClick={() => {
            setFrom(to);
            setTo(from);
            setPicked(null);
          }}
        >
          <ArrowDown size={16} />
        </button>
        <div className="swap-box">
          <div className="swap-box-label">
            <span>To</span>
          </div>
          <div className="swap-amount-row move-row">
            <output className="swap-amount mono" aria-label="You receive">
              {route ? formatRawAmount(route.received.amountRaw, assetDecimals(to.network, route.received.asset), { maxFractionDigits: route.received.asset === 'eth' ? 6 : 4 }) : '0'}
            </output>
            <SidePicker label="To" side={to} disabled={locked} onChange={changeTo} />
          </div>
        </div>

        </div>

        {route && (
          <dl className="purchase-summary" style={{ marginTop: 14, marginBottom: 0 }}>
            <div>
              <dt>You receive at least</dt>
              <dd>{showAsset(to.network, route.received.asset, route.received.minimumRaw)}</dd>
            </div>
            <div>
              <dt>Everything it costs</dt>
              <dd>{showCost(route.costBps)}</dd>
            </div>
            <div>
              <dt>Time</dt>
              <dd>{showSeconds(route.seconds)}</dd>
            </div>
          </dl>
        )}
        {route?.warnings.map((w) => (
          <p key={w} className="swap-note move-warn">
            {w}
          </p>
        ))}
        {noArrivalGas && <p className="swap-note move-warn">You confirm the last step on {networkName(to.network)}, and you have no ETH there for its network fee. Get some first.</p>}

        <button type="button" className="btn btn-primary swap-cta" disabled={button.off} onClick={button.onClick}>
          {(transfer.busy || loading) && <Loader2 size={14} className="animate-spin" />}
          {button.text}
        </button>
        {(wallet.error || stellar.error) && <p className="swap-note pf-down">{wallet.error ?? stellar.error}</p>}
        <TransferNote transfer={transfer} />
        <details className="route-why">
          <summary>How this works</summary>
          <p>
            BAG asks each bridge directly, adds up every fee and puts the cheapest way first. You sign with your own wallet and the money only ever goes to your own address. If you close the page while it is on the way, come
            back here and continue. Test networks only: this money has no value.
          </p>
        </details>
      </div>

      <div role="region" className="create3-card" aria-label="Compare routes">
        <div className="create3-card-head">
          <h2>Routes</h2>
        </div>
        {error ? (
          <p role="alert" className="swap-note pf-down">
            {error}
          </p>
        ) : loading ? (
          <p className="swap-empty">Asking every bridge…</p>
        ) : result ? (
          <>
            {result.options.length === 0 && <p className="swap-empty">{tooExpensive ? 'Every route loses 10% or more of the money right now.' : 'No bridge can do this right now.'}</p>}
            <RouteList result={result} selectedId={route?.id ?? null} onSelect={setPicked} disabled={locked} />
          </>
        ) : (
          <p className="swap-empty">{needsEvm || needsStellar ? 'Connect your wallet and type an amount. The ways to move it appear here, cheapest first.' : 'Type an amount. The ways to move it appear here, cheapest first.'}</p>
        )}
        {(tooExpensive || expensive) && (
          <label className="move-expensive">
            <input type="checkbox" checked={expensive} disabled={locked} onChange={(e) => setExpensive(e.target.checked)} /> Show routes that lose 10% or more
          </label>
        )}
      </div>
    </div>
  );
}
