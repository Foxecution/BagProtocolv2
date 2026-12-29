'use client';

import { useCallback, useRef, useState } from 'react';
import { BagError } from '@bagprotocol/stellar';
import { explainStellarError } from './client';

export interface ActionStatus {
  kind: 'info' | 'good' | 'bad';
  message: string;
  hash?: string;
}

/** Runs one wallet action at a time and keeps how it ended. `progress` replaces the text while it runs. */
export function useStellarAction() {
  const [status, setStatus] = useState<ActionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  const progress = useCallback((message: string) => setStatus({ kind: 'info', message }), []);

  const run = useCallback(
    async (waiting: string, action: () => Promise<{ message: string; hash?: string }>) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      progress(waiting);
      try {
        setStatus({ kind: 'good', ...(await action()) });
      } catch (error) {
        console.error(error);
        setStatus({ kind: 'bad', message: explainStellarError(error), hash: error instanceof BagError ? error.txHash : undefined });
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
    [progress]
  );

  return { status, busy, run, progress };
}
