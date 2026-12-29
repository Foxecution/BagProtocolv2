'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { bagClient } from './client';

/** The wallet's balances of `tokens`; null for one that could not be read. Empty until a wallet is connected. */
export function useStellarBalances(owner: string | undefined, tokens: readonly string[]) {
  const [balances, setBalances] = useState<ReadonlyMap<string, bigint | null>>(new Map());
  const key = tokens.join();
  const run = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++run.current;
    if (!owner) return setBalances(new Map());
    const rows = await Promise.all(key.split(',').filter(Boolean).map(async (t) => [t, await bagClient.balance(t, owner).catch(() => null)] as const));
    if (mine === run.current) setBalances(new Map(rows));
  }, [owner, key]);

  useEffect(() => {
    setBalances(new Map()); // another account's numbers must not stay on screen
    void refresh();
  }, [refresh]);

  return { balances, refresh };
}
