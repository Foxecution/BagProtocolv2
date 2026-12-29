'use client';

import { useCallback, useEffect, useState } from 'react';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';
import { bagClient, explainStellarError } from '@/lib/stellar/client';

/** One basket, read from the registry. `missing` when the registry has no such number. */
export function useStellarBag(id: number) {
  const [state, setState] = useState<{ bag: StellarBagRecord | null; missing: boolean; error: string | null }>({ bag: null, missing: false, error: null });
  const refresh = useCallback(async () => {
    try {
      if (id >= (await bagClient.bagCount())) return setState({ bag: null, missing: true, error: null });
      const [bag, buys] = await Promise.all([bagClient.getBag(id), bagClient.buys(id)]);
      setState({ bag: { ...bag, buys }, missing: false, error: null });
    } catch (err) {
      setState((s) => ({ ...s, error: explainStellarError(err) }));
    }
  }, [id]);
  useEffect(() => void refresh(), [refresh]);
  return { ...state, refresh };
}
