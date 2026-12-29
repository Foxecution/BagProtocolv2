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

/**
 * The portfolio on every network of the signed-in user (`userId`), plus the Stellar address kept in this browser.
 * Signed out, only the Stellar part is read, and nothing is requested without an address. `ready` false: it is not
 * known yet whether there is a session, so nothing is requested.
 */
export function usePortfolioOverview(userId: string | null, ready: boolean) {
  const [data, setData] = useState<PortfolioOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [stellarAddress, setAddress] = useState<string | null>(null);
  const run = useRef(0);
  const shownAddress = useRef<string | null>(null);

  const load = useCallback(async () => {
    const mine = ++run.current;
    const stellar = savedStellarAddress();
    setAddress(stellar);
    setError(null);
    // Signed out, the address is whose portfolio this is: another one's numbers must not stay on screen.
    if (!userId && stellar !== shownAddress.current) setData(null);
    shownAddress.current = stellar;
    if (!userId && !stellar) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const query = stellar ? `?stellar=${stellar}${userId ? '' : '&only=stellar'}` : '';
      const res = await fetch(`/api/portfolio/overview${query}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body) throw new Error(body?.error ?? `Request failed (${res.status}).`);
      if (mine === run.current) setData(body as PortfolioOverview);
    } catch (err) {
      if (mine === run.current) setError((err as Error).message);
    } finally {
      if (mine === run.current) setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    // Another account's numbers must not stay on screen.
    run.current++;
    setData(null);
    setError(null);
    setLoading(false);
    if (ready) void load();
  }, [userId, ready, load]);

  // A Stellar wallet was connected or disconnected in the header.
  useEffect(() => {
    if (!ready) return;
    const onAddress = () => void load();
    window.addEventListener(STELLAR_ADDRESS_EVENT, onAddress);
    return () => window.removeEventListener(STELLAR_ADDRESS_EVENT, onAddress);
  }, [ready, load]);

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
