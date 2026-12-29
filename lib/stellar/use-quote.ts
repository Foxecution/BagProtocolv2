'use client';

import { useEffect, useRef, useState } from 'react';
import { explainStellarError } from './client';

/**
 * A quote for exactly what is on screen: `key` names the inputs, and a quote for other inputs is never returned.
 * Null key: nothing to quote. Raise `round` to ask again for the same inputs.
 */
export function useQuote<T>(key: string | null, ask: () => Promise<T>, round = 0) {
  const [result, setResult] = useState<{ key: string; round: number; quote: T | null; error: string | null } | null>(null);
  const latest = useRef(ask);
  latest.current = ask;

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const quote = await latest.current();
        if (!cancelled) setResult({ key, round, quote, error: null });
      } catch (err) {
        if (!cancelled) setResult({ key, round, quote: null, error: explainStellarError(err) });
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, round]);

  const current = result && result.key === key && result.round === round ? result : null;
  return { quote: current?.quote ?? null, error: current?.error ?? null, loading: key !== null && !current };
}
