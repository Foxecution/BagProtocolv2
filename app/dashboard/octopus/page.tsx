'use client';

import { NetworkTabs } from '@/components/ui/NetworkTabs';
import { OCTOPUS_NETWORKS } from '@/components/octopus/networks';
import { useAppNetwork } from '@/lib/network-store';

// Octopus: one payment spread over several places (baskets and lending), and taken back the same way. One screen for
// every network; what happens on each is its panel's business (components/octopus/networks.ts).

export default function OctopusPage() {
  const [network, setNetwork] = useAppNetwork();
  const active = OCTOPUS_NETWORKS.find((n) => n.id === network) ?? OCTOPUS_NETWORKS[0];
  const { Panel } = active;

  return (
    <main className="create3" style={{ paddingBottom: 80 }}>
      <div className="create3-head">
        <span className="create3-eyebrow">Octopus</span>
        <h1>One payment, many places.</h1>
        <p className="create3-note">Spread your money over baskets and lending in one go, and take it back the same way. Everything stays in your own name.</p>
      </div>
      <NetworkTabs networks={OCTOPUS_NETWORKS.map((n) => n.id)} value={active.id} onChange={setNetwork} />
      <Panel key={active.id} />
    </main>
  );
}
