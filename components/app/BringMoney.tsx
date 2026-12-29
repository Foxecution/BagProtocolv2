'use client';

import { Loader2 } from 'lucide-react';
import type { Asset } from '@/lib/bridge-router';
import { showAsset, showCost, showSeconds } from '@/lib/bridge-router/assets';
import { planBring, type Plan, type Source } from '@/lib/bridge-router/bring';
import type { BagChain } from '@/lib/config/chains';
import { networkName } from '@/lib/config/networks';
import { TransferNote } from '@/components/swap/TransferNote';
import { useAssetBalance } from '@/hooks/use-asset-balance';
import { useTransfer } from '@/hooks/use-transfer';
import { useQuote } from '@/lib/stellar/use-quote';
import { useStellarWallet } from '@/lib/stellar/wallet-context';

/**
 * In the purchase window, when the bag's network has too little of the payment token: finds the network that has it and
 * the cheapest bridge, and brings the missing part over to the user's own address. Buying itself stays the normal purchase.
 */
export function BringMoney({ chain, asset, missingRaw, evmAddress, onArrived, onBusy }: { chain: BagChain; asset: Asset; missingRaw: bigint; evmAddress: string; onArrived: () => void; onBusy: (busy: boolean) => void }) {
  const { signer } = useStellarWallet();
  const transfer = useTransfer();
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

  const key = sources.length > 0 && missingRaw > BigInt(0) && !transfer.saved && !transfer.busy && !transfer.end ? `${chain}:${asset}:${missingRaw}:${sources.map((s) => `${s.network}=${s.usable}`).join()}` : null;
  const { quote: plan, loading } = useQuote<Plan | null>(key, () => planBring({ network: chain, asset, missing: missingRaw, recipient: evmAddress }, sources));

  const act = async (job: () => Promise<unknown>) => {
    onBusy(true);
    try {
      if (await job()) onArrived();
    } finally {
      onBusy(false);
    }
  };
  const noGas = !!plan?.route.legs[0].needsClaim && gasHere.raw === BigInt(0);
  if (!plan && !loading && !transfer.busy && !transfer.saved && !transfer.error && !transfer.end) return null;

  return (
    <div className="bring-money" data-testid="bring-money">
      {loading && !transfer.busy ? (
        <p>
          <Loader2 size={13} className="animate-spin" style={{ display: 'inline', verticalAlign: '-2px' }} /> Looking for your money on the other networks…
        </p>
      ) : plan && !transfer.saved && !transfer.busy ? (
        <>
          <b>You have enough on {networkName(plan.request.from.network)}.</b>
          <p>
            Bring {showAsset(plan.request.from.network, asset, plan.request.from.amountRaw)} here with {plan.route.legs[0].bridge}: costs {showCost(plan.route.costBps)}, takes {showSeconds(plan.route.seconds)},{' '}
            {plan.route.signatures} confirmations. Then you buy as usual.
          </p>
          {noGas && <p className="move-warn">You have no ETH on {networkName(chain)} for its network fee. Get some there first.</p>}
          <button type="button" className="btn btn-ghost" disabled={noGas} onClick={() => void act(() => transfer.start(plan.request, plan.route))}>
            Bring it here
          </button>
        </>
      ) : null}
      <TransferNote transfer={{ ...transfer, resume: async () => (await act(transfer.resume), null) }} />
      {/* The balance can lag a few seconds behind; offering the same transfer again would send it twice. */}
      {transfer.end && (
        <button type="button" className="btn btn-ghost" onClick={onArrived}>
          Check my balance again
        </button>
      )}
    </div>
  );
}
