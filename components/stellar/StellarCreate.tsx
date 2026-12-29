'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AllocationEditor } from '@/components/create/AllocationEditor';
import { AssetIcon } from '@/components/create/AssetIcon';
import { AssetSelector } from '@/components/create/AssetSelector';
import { CreateSteps } from '@/components/create/CreateSteps';
import { NetworkSelector } from '@/components/create/NetworkSelector';
import { allocationColor, allocationGradient } from '@/lib/allocation-colors';
import { networkName } from '@/lib/config/networks';
import { STELLAR, parseStellarBagId, stellarBagId } from '@/lib/config/stellar';
import type { Asset } from '@/lib/create-assets-data';
import { bagClient, explainStellarError } from '@/lib/stellar/client';
import { useStellarAction } from '@/lib/stellar/use-stellar-action';
import { useStellarWallet } from '@/lib/stellar/wallet-context';
import { bpsToPercent, equalWeightsBps, setWeightKeepingTotal } from '@/lib/weight-input';
import { ActionNote } from './ActionNote';

const STOCKS = new Set(['tAAPL', 'tNVDA']);
const ASSETS: Asset[] = STELLAR.tokens.map((t) => ({
  id: t.address,
  symbol: t.symbol,
  name: t.name,
  type: STOCKS.has(t.symbol) ? 'stock' : 'crypto',
  icon: '',
  chain: 'stellar',
  address: t.address,
  decimals: t.decimals,
}));
const MIN_ASSETS = 2;

/** Create on Stellar: one signature publishes the Bag in the registry. Same layout as the other networks' form. */
export function StellarCreate({ onNetworkChange }: { onNetworkChange: (network: string) => void }) {
  const router = useRouter();
  const { signer, connect, isConnecting, error: walletError } = useStellarWallet();
  const { status, busy, run } = useStellarAction();
  const [deployable, setDeployable] = useState<string[]>(['stellar']);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [weights, setWeights] = useState<number[]>([]);
  const [forkError, setForkError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/deploy/chains')
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { deployable?: string[] } | null) => b?.deployable && setDeployable(b.deployable))
      .catch(() => {}); // Stellar needs nothing from the server, so it stays available.
  }, []);

  // Fork: start from another Bag's assets and weights.
  useEffect(() => {
    const id = parseStellarBagId(new URLSearchParams(window.location.search).get('fork') ?? '');
    if (id === null) return;
    bagClient
      .getBag(id)
      .then((bag) => {
        const assets = bag.assets.filter((a) => ASSETS.some((x) => x.id === a.token));
        setPicked(assets.map((a) => a.token));
        setWeights(assets.map((a) => a.weightBps));
      })
      .catch((err) => setForkError(explainStellarError(err)));
  }, []);

  const pick = (next: string[]) => {
    setPicked(next);
    setWeights(equalWeightsBps(next.length));
  };
  const total = weights.reduce((s, w) => s + w, 0);
  const badWeights = total !== 10_000 || weights.some((w) => w <= 0);
  const blocker = !name.trim()
    ? 'Name your Bag'
    : picked.length < MIN_ASSETS
      ? 'Pick at least two assets'
      : badWeights
        ? 'Weights must total 100%'
        : null;
  const symbolOf = (id: string) => ASSETS.find((a) => a.id === id)!.symbol;

  const publish = async () => {
    const wallet = signer ?? (await connect());
    if (!wallet) return;
    await run('Confirm the new Bag in your wallet…', async () => {
      const { hash, value } = await bagClient.createBag(name.trim(), picked.map((token, i) => ({ token, weightBps: weights[i] })), wallet);
      router.push(`/dashboard/bag/${stellarBagId(value)}`);
      return { message: 'Your Bag is live.', hash };
    });
  };

  return (
    <main className="create3" style={{ paddingBottom: 80 }}>
      <div className="create3-head">
        <span className="create3-eyebrow">Create</span>
        <h1>Pick the assets. Watch your Bag fill.</h1>
        <p className="lead">Three short steps. Nothing is published before the last one.</p>
      </div>
      <CreateSteps
        locked={busy}
        steps={[
          { title: 'Network and assets', missing: picked.length < MIN_ASSETS ? 'Pick at least two assets' : null, body: <>
          <div className="field">
            <label>Deploy on</label>
            <NetworkSelector selected="stellar" onChange={onNetworkChange} deployable={deployable} />
          </div>
          <AssetSelector assets={ASSETS} selectedIds={picked} onSelect={(id) => pick([...picked, id])} onDeselect={(id) => pick(picked.filter((x) => x !== id))} />
          </> },
          { title: 'Name and weights', missing: !name.trim() ? 'Name your Bag' : badWeights ? 'Weights must total 100%' : null, body: <>
          <div className="field">
            <label htmlFor="stellar-bag-name">Bag name *</label>
            <input id="stellar-bag-name" type="text" maxLength={48} placeholder="e.g., Tech & Gold" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          {picked.length > 0 ? (
            <AllocationEditor
              assetPool={ASSETS}
              assetIds={picked}
              allocations={Object.fromEntries(picked.map((id, i) => [id, weights[i] / 100]))}
              investmentAmount={0}
              onAllocationChange={(id, value) => setWeights((w) => setWeightKeepingTotal(w, picked.indexOf(id), Math.max(0, Math.min(100, value || 0)) * 100))}
              onAutoBalance={() => setWeights(equalWeightsBps(picked.length))}
            />
          ) : (
            <p className="create3-note">Weights appear here once you pick assets. Moving one slider moves the others, so the total stays at 100%.</p>
          )}
          {forkError && <p role="alert" className="pf-note pf-down">The bag to fork could not be loaded: {forkError}</p>}
          </> },
          { title: 'Review and publish', missing: null, body: <>
          <div className="summary-row"><span className="l">Network</span><span className="v">{networkName('stellar')}</span></div>
          <div className="summary-row"><span className="l">Weights</span><span className="v">Fixed once published</span></div>
          <div className="summary-row"><span className="l">Creator fee</span><span className="v">None</span></div>
          <div className="summary-row"><span className="l">Creation fee</span><span className="v">Network fee only</span></div>
          <button type="button" className="btn btn-primary create3-cta" disabled={blocker !== null || busy || isConnecting} onClick={() => void publish()}>
            {blocker ?? (signer ? 'Publish Bag' : 'Connect wallet and publish')}
          </button>
          {walletError && !signer && <p role="alert" className="pf-note pf-down">{walletError}</p>}
          <ActionNote status={status} />
          <p className="create3-note">One signature publishes the Bag. Rebalancing and creator fees are not available on Stellar.</p>
          </> },
        ]}
        aside={<>
          <div className="create3-card-head">
            <h2>Your Bag</h2>
            <span className="bag-chain-tag">{networkName('stellar')}</span>
          </div>
          <div className="plan-head">
            <b>{name.trim() || 'No name yet'}</b>
            <span className={`create3-ready ${blocker ? '' : 'ok'}`}>{blocker ? 'DRAFT' : 'READY'}</span>
          </div>
          <div className="create3-bag" aria-hidden="true">
            <div className="create3-bag-handle" />
            <div className="create3-bag-body">
              {picked.length === 0 ? <span className="create3-bag-empty">Pick assets to drop them in</span> : picked.map((id) => <AssetIcon key={id} asset={{ symbol: symbolOf(id) }} />)}
            </div>
          </div>
          <div className="create3-donut-row" hidden={picked.length === 0}>
            <div className="bag-donut" style={{ background: allocationGradient(weights.map((w) => ({ weight: w / 100 }))), width: 120, height: 120 }}>
              <div className="bag-donut-hole" style={{ width: 76, height: 76 }}>
                <span style={{ fontSize: 22, fontWeight: 700, color: 'var(--ink)' }}>{picked.length}</span>
                <span style={{ fontSize: 11, color: 'var(--mute)' }}>assets</span>
              </div>
            </div>
            <ul className="create3-legend">
              {picked.map((id, i) => (
                <li key={id}>
                  <span className="bag-swatch" style={{ background: allocationColor(i) }} />
                  <span className="sym">{symbolOf(id)}</span>
                  <span className="pct">{bpsToPercent(weights[i])}%</span>
                </li>
              ))}
            </ul>
          </div>
        </>}
      />
    </main>
  );
}
