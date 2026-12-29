'use client';

import dynamic from 'next/dynamic';
import { useState } from 'react';
import Link from 'next/link';
import { EvmPlans } from './EvmPlans';

// Brings the Stellar SDK with it, so it is loaded only for someone with a Stellar address.
const StellarPlans = dynamic(() => import('@/components/stellar/StellarPlans').then((m) => m.StellarPlans), { ssr: false });

/** Every automatic purchase and rebalancing the user has set up, on all networks, in one place. */
export function AutomaticPlans({ signedIn, stellarAddress, onChanged }: { signedIn: boolean; stellarAddress: string | null; onChanged: () => void }) {
  // Null until every plan there could be read: "nothing runs" is only said when it is known.
  const [evm, setEvm] = useState<number | null>(null);
  const [stellar, setStellar] = useState<number | null>(null);
  return (
    <div id="plans" style={{ marginTop: 40 }}>
      <span className="section-label">Automatic plans</span>
      {(!signedIn || evm === 0) && (!stellarAddress || stellar === 0) && (
        <p className="pf-note">
          Nothing runs by itself for you right now. To buy on a schedule or keep a bag on target, <Link href="/dashboard/explore" className="pf-link">open a bag</Link> and look for “Put your money to work”.
        </p>
      )}
      <div className="stellar-plans">
        {signedIn && <EvmPlans onCount={setEvm} />}
        {stellarAddress && <StellarPlans key={stellarAddress} address={stellarAddress} onChanged={onChanged} onCount={setStellar} />}
      </div>
    </div>
  );
}
