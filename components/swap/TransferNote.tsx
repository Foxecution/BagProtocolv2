'use client';

import { Loader2 } from 'lucide-react';
import { nameOf } from '@/lib/bridge-router';
import { showAsset, txLink } from '@/lib/bridge-router/assets';
import type { TransferEnd } from '@/lib/bridge-router/transfer';
import type { useTransfer } from '@/hooks/use-transfer';

const ENDS: Record<TransferEnd['state'], string> = {
  arrived: 'Your money has arrived.',
  refunded: 'No one delivered it in time, so the money went back to where it came from.',
  bought: 'Bought. The basket is in your wallet.',
  held: '',
  returned: 'The money is back at your own address.',
};

/** Where a transfer is, what went wrong with it, and how to go on with one that was interrupted. */
export function TransferNote({ transfer }: { transfer: ReturnType<typeof useTransfer> }) {
  const { saved, step, busy, error, end, resume, buyAgain, moneyBack, forget } = transfer;
  const ref = saved && 'ref' in saved.at ? saved.at.ref : null;
  const rest = saved && 'rest' in saved.at ? saved.at.rest : null;
  const held = !!saved?.basket && !!saved.held;
  return (
    <div role="status" aria-live="polite">
      {step && (
        <p className="swap-note">
          <Loader2 size={14} className="animate-spin" style={{ display: 'inline', verticalAlign: '-2px' }} /> {step}
        </p>
      )}
      {saved && !busy && (
        <div className="transfer-saved">
          <b>{held ? `Your money is on ${nameOf(saved.to.network)}, but the basket was not bought.` : `You have a ${saved.basket ? 'purchase' : 'transfer'} on ${nameOf(saved.to.network)} that is not finished.`}</b>
          <p>
            {held
              ? `Usually the prices moved while the money was on its way. Try once more, or take the money to your own address there. ${saved.to.network === 'stellar' ? 'Taking it back is confirmed in your Stellar wallet.' : 'Either needs a little ETH on that network.'}`
              : saved.basket
                ? 'The payment was sent, and the basket is bought when it arrives. Continue to see it through.'
                : rest ? `${showAsset(rest.network, rest.asset, rest.amountRaw)} is at your own address on ${nameOf(rest.network)}.` : 'The payment was sent. Continue to receive the money.'}{' '}
            {ref && (
              <a href={txLink(ref.from, ref.sourceTxHash)} target="_blank" rel="noreferrer">
                View payment →
              </a>
            )}
          </p>
          <div className="swap-actions">
            <button type="button" className="btn btn-primary" onClick={() => void (held ? buyAgain() : resume())}>
              {held ? 'Try again' : 'Continue'}
            </button>
            {held && (
              <button type="button" className="btn btn-ghost" onClick={() => void moneyBack()}>
                Take the money back
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              title="Only removes it from this screen. The payment itself is not cancelled."
              onClick={() => window.confirm('Remove it from this screen? The payment is not cancelled. Keep its transaction link if the money has not arrived yet.') && forget()}
            >
              Remove from here
            </button>
          </div>
        </div>
      )}
      {error && <p className="swap-note pf-down">{error}</p>}
      {end && ENDS[end.state] && (
        <p className={end.state === 'arrived' || end.state === 'bought' ? 'swap-note pf-up' : 'swap-note'}>
          {ENDS[end.state]} {end.state === 'bought' && end.note}{' '}
          {(end.state === 'bought' || end.state === 'returned') && end.hash && (
            <a href={txLink(end.network, end.hash)} target="_blank" rel="noreferrer">
              View transaction →
            </a>
          )}
        </p>
      )}
    </div>
  );
}
