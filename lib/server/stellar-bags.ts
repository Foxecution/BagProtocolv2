import { STELLAR } from '@/lib/config/stellar';
import { isHiddenBag } from '@/stellar/app/src/hidden-bags';
import { bagClient } from '@/lib/stellar/client';
import type { StellarBagRecord } from '@/lib/stellar/bag-view';

// The newest baskets in the Stellar registry. Reading one takes two calls to the network, so the list is kept for half
// a minute and shared by every visitor.

const NEWEST = 20;
const MAX_AGE_MS = 30_000;

let cached: { at: number; bags: Promise<StellarBagRecord[]> } | null = null;

async function read(): Promise<StellarBagRecord[]> {
  const count = await bagClient.bagCount();
  const ids = Array.from({ length: count }, (_, i) => count - 1 - i)
    .filter((id) => !isHiddenBag(id, STELLAR.registry))
    .slice(0, NEWEST);
  return Promise.all(
    ids.map(async (id) => {
      const [bag, buys] = await Promise.all([bagClient.getBag(id), bagClient.buys(id)]);
      return { ...bag, buys };
    })
  );
}

export function listStellarBags(now = Date.now()): Promise<StellarBagRecord[]> {
  if (cached && now - cached.at < MAX_AGE_MS) return cached.bags;
  const entry = { at: now, bags: read() };
  cached = entry;
  // A failure is not kept: the next visitor tries again.
  entry.bags.catch(() => {
    if (cached === entry) cached = null;
  });
  return entry.bags;
}
