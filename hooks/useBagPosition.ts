'use client';

import { useEffect, useState } from 'react';
import { useWallet } from '@/lib/wallet-context';

/** The signed-in user's position in one Bag, as GET /api/portfolio/positions returns it. */
export interface BagPositionView {
  bagId: string;
  strategyExposure: string | null;
  effectivePosition: string | null;
  /** What the wallet holds, up to what BAG tracks for this strategy: what can be sold. */
  observedWallet: string | null;
  hasDrift: boolean;
  costBasis: string | null;
  realizedPnl: string | null;
}

export interface BagPositionState {
  signedIn: boolean;
  /** undefined while loading, null when the user never bought this Bag. */
  position: BagPositionView | null | undefined;
  error: string | null;
  /** True unless we know the user holds nothing: an amount nobody could read counts as held. */
  holds: boolean;
}

const known0 = (v: string | null) => v !== null && Number(v) === 0;

export function useBagPosition(bagId: string, refreshKey?: unknown): BagPositionState {
  const { authUser } = useWallet();
  const userId = authUser?.id ?? null;
  const [loaded, setLoaded] = useState<{ key: string; position: BagPositionView | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = `${userId}:${bagId}`;

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    setError(null);
    fetch('/api/portfolio/positions', { credentials: 'same-origin' })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status}).`);
        return (body.positions as BagPositionView[]).find((p) => p.bagId === bagId) ?? null;
      })
      .then((position) => {
        if (!cancelled) setLoaded({ key, position });
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, bagId, key, refreshKey]);

  const position = userId && loaded?.key === key ? loaded.position : undefined;
  const holds = !!userId && (position ? !(known0(position.strategyExposure) && known0(position.observedWallet)) : position === undefined && error !== null);
  return { signedIn: !!userId, position, error, holds };
}
