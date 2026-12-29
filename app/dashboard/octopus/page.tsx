'use client';

import dynamic from 'next/dynamic';
import { useState } from 'react';
import { InvestTabs } from '@/components/app/InvestTabs';
import { NetworkTabs } from '@/components/ui/NetworkTabs';
import { OCTOPUS_NETWORKS, octopusNetwork } from '@/components/octopus/networks';
import { useAppNetwork } from '@/lib/network-store';

// Octopus: one payment spread over several places (baskets and lending), and taken back the same way. One screen for
// every network; what happens on each is its panel's business (components/octopus/networks.ts).

const CrossChainPanel = dynamic(() => import('@/components/octopus/CrossChainPanel').then((m) => m.CrossChainPanel), { ssr: false });

export default function OctopusPage() {
  const [across, setAcross] = useState(false);
  const [network, setNetwork] = useAppNetwork();
  const active = octopusNetwork(network);
  const { Panel } = active;

  return (
    <main className="create3" style={{ paddingBottom: 80 }}>
      <InvestTabs active="octopus" />
      <div className="create3-head">
        <h1>One payment, many places.</h1>
        <p className="create3-note">Spread your money over baskets and lending in one go, and take it back the same way. Everything stays in your own name.</p>
      </div>
      <div className="chip-row" role="group" aria-label="Where to invest">
        <button type="button" className={across ? 'chip' : 'chip active'} aria-pressed={!across} onClick={() => setAcross(false)}>One network</button>
        <button type="button" className={across ? 'chip active' : 'chip'} aria-pressed={across} onClick={() => setAcross(true)}>Across networks</button>
      </div>
      {across ? (
        <CrossChainPanel />
      ) : (
        <>
          <NetworkTabs networks={OCTOPUS_NETWORKS.map((n) => n.id)} value={active.id} onChange={setNetwork} />
          <Panel key={active.id} />
        </>
      )}
    </main>
  );
}
