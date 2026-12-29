'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { YIELD_VAULTS, idleYieldEnabled } from '@/lib/config/yield-vaults';
import { BAG_CHAINS } from '@/lib/config/chains';
import { fromBigJson, toBigJson } from '@/lib/automation/json';
import { describeWalletError } from '@/lib/blockchain/wallet-error';
import { authorizeYieldForDca } from '@/lib/yield/client';
import type { PlanYieldView } from '@/lib/yield/automation';

// Under an active buying plan: lets the purchases be funded from the owner's lending vault.
// Renders nothing unless the deployment offers it. docs/IDLE_YIELD.md.

async function request<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, credentials: 'same-origin', ...(body ? { headers: { 'content-type': 'application/json' }, body: toBigJson(body) } : {}) });
  const text = await res.text();
  if (res.ok) return fromBigJson<T>(text);
  let error = `Request failed (${res.status}).`;
  try {
    error = (JSON.parse(text) as { error?: string }).error ?? error;
  } catch {
    // Not JSON: the status says enough.
  }
  throw new Error(error);
}

export function PlanYield({ url, wallet, chainId }: { url: string; wallet: string; chainId: number }) {
  const [view, setView] = useState<PlanYieldView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (idleYieldEnabled()) request<PlanYieldView>(url, 'GET').then(setView, () => setView(null));
  }, [url]);
  useEffect(() => load(), [load]);

  const offer = view?.offer;
  const vault = offer && YIELD_VAULTS.find((v) => BAG_CHAINS[v.chain].chainId === chainId && v.address.toLowerCase() === offer.vaultAddress.toLowerCase());
  if (!offer || !vault) return null;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      const { message, rejected } = describeWalletError(e);
      setError(rejected ? 'You rejected the request in your wallet.' : message);
    } finally {
      setBusy(false);
      load();
    }
  };
  const turnOn = () => act(async () => request(url, 'POST', await authorizeYieldForDca({ vault, owner: wallet, topUp: offer.topUp, keeper: offer.caller, schedule: offer.schedule })));
  const turnOff = () => act(() => request(url, 'DELETE'));

  return (
    <div className="text-sm text-white/60 mb-4" data-testid="plan-yield">
      {view.attached ? (
        <>
          <p className="mb-2">
            Purchases are funded from your {vault.name} vault when your wallet is short. Keep the money for later purchases there and it earns until it is used.
          </p>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={turnOff}>Stop using the vault</button>
        </>
      ) : (
        <>
          <p className="mb-2">
            Earn on the {vault.asset.symbol} waiting for later purchases: deposit it in the {vault.name} vault on the <Link href="/dashboard/portfolio">Portfolio page</Link>, then let each purchase take only what it needs. It can only move from the vault to your own wallet, and never more than this plan’s budget. The vault can lose money. If it cannot pay in time, that purchase is skipped.
          </p>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={turnOn}>{busy ? 'Check your wallet…' : 'Fund purchases from the vault'}</button>
        </>
      )}
      {error && <p role="alert" className="mt-2 text-red-400">{error}</p>}
    </div>
  );
}
