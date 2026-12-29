'use client';

import { useCallback, useEffect, useState } from 'react';
import { toBag, type StellarBagRecord } from '@/lib/stellar/bag-view';
import type { Bag } from '@/types';

/** The newest baskets on Stellar, in the same shape as the other networks' Bags. */
export function useStellarBags() {
  const [bags, setBags] = useState<Bag[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setIsLoading(true);
    setError(null);
    fetch('/api/stellar/bags')
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { bags?: StellarBagRecord[]; error?: string } | null;
        if (!res.ok || !body?.bags) throw new Error(body?.error ?? `Request failed (${res.status}).`);
        setBags(body.bags.map(toBag));
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setIsLoading(false));
  }, []);

  useEffect(() => refresh(), [refresh]);

  return { bags, isLoading, error, refresh };
}
