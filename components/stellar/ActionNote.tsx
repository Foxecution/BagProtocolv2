import { STELLAR_EXPLORER } from '@/lib/config/stellar';
import type { ActionStatus } from '@/lib/stellar/use-stellar-action';

/** How the last wallet action is going or how it ended. */
export function ActionNote({ status }: { status: ActionStatus | null }) {
  return (
    <div role="status" aria-live="polite">
      {status && (
        <p className={`swap-note ${status.kind === 'good' ? 'pf-up' : status.kind === 'bad' ? 'pf-down' : ''}`}>
          {status.message}{' '}
          {status.hash && (
            <a href={`${STELLAR_EXPLORER}/tx/${status.hash}`} target="_blank" rel="noreferrer">
              View transaction →
            </a>
          )}
        </p>
      )}
    </div>
  );
}
