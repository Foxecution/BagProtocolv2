'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { Asset } from '@/lib/bridge-router';
import { showAsset, showCost, showSeconds } from '@/lib/bridge-router/assets';
import { oneGoIsBetter, planBasket, type BasketAsk, type BasketPlan } from '@/lib/bridge-router/basket';
import { planBring, type Plan, type Source } from '@/lib/bridge-router/bring';
import { isEvm } from '@/lib/bridge-router/networks';
import type { TransferEnd } from '@/lib/bridge-router/transfer';
import type { BagChain } from '@/lib/config/chains';
import { networkName } from '@/lib/config/networks';
import { TransferNote } from '@/components/swap/TransferNote';
import { useAssetBalance } from '@/hooks/use-asset-balance';
import { useTransfer } from '@/hooks/use-transfer';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarWallet } from '@/lib/stellar/wallet-context';

interface Props {
  bagId: string;
  chain: BagChain;
  asset: Asset;
  /** What the user wants to pay for the Bag, and how much of it is missing here. */
  amountRaw: bigint;
  missingRaw: bigint;
  evmAddress: string;
  signedIn: boolean;
  onArrived: () => void;
  onBought: () => void;
  onBusy: (busy: boolean) => void;
}

/** Approving and buying, after the money was brought here. */
const BUY_SIGNATURES = { stable: 2, eth: 1 };

/**
 * In the purchase window, when the Bag's network has too little of the payment token: finds the network that has it.
 * Two ways on: pay there and have the Bag bought on arrival, or bring the missing part to the user's own address and
 * buy as usual. One is shown, the other is a line below it.
 */
export function BringMoney({ bagId, chain, asset, amountRaw, missingRaw, evmAddress, signedIn, onArrived, onBought, onBusy }: Props) {
  const { signer } = useStellarWallet();
  const transfer = useTransfer();
  const [other, setOther] = useState(false);
  const [round, setRound] = useState(0);
  const base = useAssetBalance('base', asset, evmAddress, undefined);
  const arbitrum = useAssetBalance('arbitrum', asset, evmAddress, undefined);
  const robinhood = useAssetBalance('robinhood', asset, evmAddress, undefined);
  const stellar = useAssetBalance('stellar', 'stable', null, signer?.address);
  const gasHere = useAssetBalance(chain, 'eth', evmAddress, undefined);

  const sources: Source[] = [
    { network: 'base' as const, asset, address: evmAddress, usable: base.usable },
    { network: 'arbitrum' as const, asset, address: evmAddress, usable: arbitrum.usable },
    { network: 'robinhood' as const, asset, address: evmAddress, usable: robinhood.usable },
    { network: 'stellar' as const, asset: 'stable' as const, address: signer?.address ?? '', usable: stellar.usable },
  ].flatMap((s) => (s.network !== chain && s.asset === asset && s.address && s.usable !== null && s.usable > BigInt(0) ? [{ ...s, usable: s.usable }] : []));

  const idle = missingRaw > BigInt(0) && !transfer.saved && !transfer.busy && !transfer.end;
  const bringKey = idle && sources.length > 0 ? `${chain}:${asset}:${missingRaw}:${sources.map((s) => `${s.network}=${s.usable}`).join()}` : null;
  const bring = useQuote<Plan | null>(bringKey, () => planBring({ network: chain, asset, missing: missingRaw, recipient: evmAddress }, sources), round);

  // The whole purchase is paid from one network. Both count USDC in 6 decimals.
  const payFrom = asset === 'stable' && signedIn ? sources.flatMap((s) => (s.usable >= amountRaw && isEvm(s.network) && s.network !== 'robinhood' ? [s.network] : []))[0] : undefined;
  const ask: BasketAsk | null = payFrom ? { bagId, network: chain, from: { network: payFrom, amountRaw: `${amountRaw}` }, owner: evmAddress } : null;
  const oneGo = useQuote<BasketPlan | null>(idle && ask ? `${bagId}:${payFrom}:${amountRaw}` : null, () => planBasket(ask!), round);

  const act = async (job: () => Promise<TransferEnd | null>) => {
    // One that was interrupted can belong to another Bag.
    const bought = transfer.saved?.basket ? transfer.saved.basket.bagId : bagId;
    onBusy(true);
    try {
      const end = await job();
      if (end?.state === 'bought' && bought === bagId) onBought();
      else if (end && end.state !== 'held') onArrived();
      // Stopped, perhaps by a new price: show today's.
      else setRound((r) => r + 1);
    } finally {
      onBusy(false);
    }
  };

  const loading = bring.loading || oneGo.loading;
  const [plan, buy] = [bring.quote, oneGo.quote];
  if (!plan && !buy && !loading && !transfer.busy && !transfer.saved && !transfer.error && !transfer.end) return null;

  const hasGas = gasHere.raw !== BigInt(0);
  const needsGas = !!plan?.route.legs[0].needsClaim && !hasGas;
  const buyFirst = !!buy && oneGoIsBetter({ costBps: buy.route.costBps, paidRaw: amountRaw }, plan && { costBps: plan.route.costBps, movedRaw: missingRaw }, hasGas);
  const showBuy = !!buy && (!plan || buyFirst !== other);
  const bringSignatures = plan ? plan.route.signatures + BUY_SIGNATURES[asset] : 0;

  return (
    <div className="bring-money" data-testid="bring-money">
      {loading && !transfer.busy ? (
        <p>
          <Loader2 size={13} className="animate-spin" style={{ display: 'inline', verticalAlign: '-2px' }} /> Looking for your money on the other networks…
        </p>
      ) : (plan || buy) && !transfer.saved && !transfer.busy && !transfer.end ? (
        <>
          <b>You have enough on {networkName(showBuy ? payFrom! : plan!.request.from.network)}.</b>
          {showBuy ? (
            <>
              <p>
                Pay {showAsset(payFrom!, asset, `${amountRaw}`)} there and the basket arrives here: costs {showCost(buy.route.costBps)}, takes {showSeconds(buy.route.seconds)}, {buy.route.signatures} confirmations, all on{' '}
                {networkName(payFrom!)}.
              </p>
              <button type="button" className="btn btn-primary" onClick={() => void act(() => transfer.buy(ask!, buy.route))}>
                Buy from {networkName(payFrom!)}
              </button>
            </>
          ) : (
            <>
              <p>
                Bring {showAsset(plan!.request.from.network, asset, plan!.request.from.amountRaw)} here with {plan!.route.legs[0].bridge}, then buy as usual: costs {showCost(plan!.route.costBps)}, takes {showSeconds(plan!.route.seconds)},{' '}
                {bringSignatures} confirmations in all.
              </p>
              {needsGas && <p className="move-warn">You have no ETH on {networkName(chain)} for its network fee. Get some there first.</p>}
              <button type="button" className="btn btn-ghost" disabled={needsGas} onClick={() => void act(() => transfer.start(plan!.request, plan!.route))}>
                Bring it here
              </button>
            </>
          )}
          {plan && buy && (
            <p className="bring-other">
              <button type="button" className="link-button" onClick={() => setOther(!other)}>
                {showBuy ? `Or bring the money here first: ${showCost(plan.route.costBps)}, ${bringSignatures} confirmations` : `Or buy from ${networkName(payFrom!)} in one go: ${showCost(buy.route.costBps)}, ${buy.route.signatures} confirmations`}
              </button>
            </p>
          )}
        </>
      ) : null}
      <TransferNote
        transfer={{
          ...transfer,
          resume: async () => (await act(transfer.resume), null),
          buyAgain: async () => (await act(transfer.buyAgain), null),
          moneyBack: async () => (await act(transfer.moneyBack), null),
        }}
      />
      {/* The balance can lag a few seconds behind; offering the same transfer again would send it twice. */}
      {transfer.end && transfer.end.state !== 'bought' && transfer.end.state !== 'held' && (
        <button type="button" className="btn btn-ghost" onClick={onArrived}>
          Check my balance again
        </button>
      )}
    </div>
  );
}
