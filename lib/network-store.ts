'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { isAppNetwork, type AppNetwork } from '@/lib/config/networks';

// The network last chosen on Swap, Octopus or Create, kept in this browser so the next screen opens on it.

const KEY = 'bag-protocol:network';
const listeners = new Set<() => void>();
let memory: AppNetwork | null = null;

function read(): AppNetwork {
  if (memory) return memory;
  try {
    const saved = window.localStorage.getItem(KEY);
    if (isAppNetwork(saved)) return saved;
  } catch {
    // See useAppNetwork().
  }
  return 'robinhood';
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useAppNetwork(): [AppNetwork, (next: AppNetwork) => void] {
  const network = useSyncExternalStore(subscribe, read, () => 'robinhood' as const);
  const choose = useCallback((next: AppNetwork) => {
    try {
      window.localStorage.setItem(KEY, next);
    } catch {
      memory = next; // Storage is off: remembered until the page is closed.
    }
    listeners.forEach((l) => l());
  }, []);
  return [network, choose];
}
