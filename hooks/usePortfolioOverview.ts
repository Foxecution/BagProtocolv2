'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { STELLAR_ADDRESS_EVENT, STELLAR_ADDRESS_KEY, STELLAR_TESTNET, looksLikeStellarAddress } from '@/lib/config/stellar';
import type { PortfolioOverview } from '@/lib/portfolio/types';

function savedStellarAddress(): string | null {
  if (!STELLAR_TESTNET) return null;
  try {
    const v = window.localStorage.getItem(STELLAR_ADDRESS_KEY);
    return v && looksLikeStellarAddress(v) ? v : null;
  } catch {
    return null;
  }
}

/** The signed-in user's portfolio on every network. `userId` null: signed out, nothing is requested. */
export function usePortfolioOverview(userId: string | null) {
  const [data, setData] = useState<PortfolioOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [stellarAddress, setAddress] = useState<string | null>(null);
  const run = useRef(0);

  const load = useCallback(async () => {
    const mine = ++run.current;
    const stellar = savedStellarAddress();
    setAddress(stellar);
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/portfolio/overview${stellar ? `?stellar=${stellar}` : ''}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body) throw new Error(body?.error ?? `Request failed (${res.status}).`);
      if (mine === run.current) setData(body as PortfolioOverview);
    } catch (err) {
      if (mine === run.current) setError((err as Error).message);
    } finally {
      if (mine === run.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Another account's numbers must not stay on screen.
    run.current++;
    setData(null);
    setError(null);
    setLoading(false);
    if (userId) void load();
  }, [userId, load]);

  // A Stellar wallet was connected or disconnected in the header.
  useEffect(() => {
    if (!userId) return;
    const onAddress = () => void load();
    window.addEventListener(STELLAR_ADDRESS_EVENT, onAddress);
    return () => window.removeEventListener(STELLAR_ADDRESS_EVENT, onAddress);
  }, [userId, load]);

  /** Remembers the address in this browser only (null forgets it) and reloads. */
  const setStellarAddress = useCallback(
    (address: string | null) => {
      try {
        if (address) window.localStorage.setItem(STELLAR_ADDRESS_KEY, address);
        else window.localStorage.removeItem(STELLAR_ADDRESS_KEY);
      } catch {
        // Storage is off in this browser: nothing to remember.
      }
      void load();
    },
    [load]
  );

  return { data, error, loading, reload: load, stellarAddress, setStellarAddress };
}
