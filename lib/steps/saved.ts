import type { SavedFlow } from './run';

// The chain of steps that is not finished yet, kept in this browser. Small on purpose: pages read it before loading the engine.

const KEY = 'bag-protocol:steps';

export function loadSavedFlow(): SavedFlow | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null', (k, v) => (k === 'amount' && typeof v === 'string' ? BigInt(v) : v)) as SavedFlow | null;
    return saved?.flow?.steps && saved.owner ? saved : null;
  } catch {
    return null;
  }
}

/** False when the browser refuses to keep it. */
export function storeSavedFlow(next: SavedFlow | null): boolean {
  try {
    if (next) window.localStorage.setItem(KEY, JSON.stringify(next, (_, v) => (typeof v === 'bigint' ? `${v}` : v)));
    else window.localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
