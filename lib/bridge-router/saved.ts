import type { Transfer } from './transfer';

// The transfer that has not arrived yet, kept in this browser. Small on purpose: pages read it before loading the router.

const KEY = 'bag-protocol:transfer';

export function loadTransfer(): Transfer | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Transfer | null;
    return saved?.at && saved.to ? saved : null;
  } catch {
    return null;
  }
}

export function storeTransfer(next: Transfer | null): void {
  try {
    if (next) window.localStorage.setItem(KEY, JSON.stringify(next));
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage is off: known until the page is closed.
  }
}
