'use client';

import { Loader2 } from 'lucide-react';
import { nameOf } from '@/lib/bridge-router';
import { showAsset, txLink } from '@/lib/bridge-router/assets';
import type { useTransfer } from '@/hooks/use-transfer';

/** Where a transfer is, what went wrong with it, and how to go on with one that was interrupted. */
export function TransferNote({ transfer }: { transfer: ReturnType<typeof useTransfer> }) {
  const { saved, step, busy, error, end, resume, forget } = transfer;
  const ref = saved && 'ref' in saved.at ? saved.at.ref : null;
  const rest = saved && 'rest' in saved.at ? saved.at.rest : null;
  return (
    <div role="status" aria-live="polite">
      {step && (
        <p className="swap-note">
          <Loader2 size={14} className="animate-spin" style={{ display: 'inline', verticalAlign: '-2px' }} /> {step}
        </p>
      )}
      {saved && !busy && (
        <div className="transfer-saved">
          <b>You have a transfer to {nameOf(saved.to.network)} that is not finished.</b>
          <p>
            {rest ? `${showAsset(rest.network, rest.asset, rest.amountRaw)} is at your own address on ${nameOf(rest.network)}.` : 'The payment was sent. Continue to receive the money.'}{' '}
            {ref && (
              <a href={txLink(ref.from, ref.sourceTxHash)} target="_blank" rel="noreferrer">
                View payment →
              </a>
            )}
          </p>
          <div className="swap-actions">
            <button type="button" className="btn btn-primary" onClick={() => void resume()}>
              Continue
            </button>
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
      {end && (
        <p className={end.state === 'arrived' ? 'swap-note pf-up' : 'swap-note'}>{end.state === 'arrived' ? 'Your money has arrived.' : 'No one delivered it in time, so the money went back to where it came from.'}</p>
      )}
    </div>
  );
}
