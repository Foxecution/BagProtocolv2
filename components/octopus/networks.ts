import dynamic from 'next/dynamic';
import type { ComponentType } from 'react';
import type { AppNetwork } from '@/lib/config/networks';

// The networks the Octopus page offers. A panel takes no props: it loads its own wallet and data. Each one is loaded
// only when its tab is opened, so one network's libraries never slow down another's.

export interface OctopusNetwork {
  id: AppNetwork;
  Panel: ComponentType;
}

export const OCTOPUS_NETWORKS: OctopusNetwork[] = [
  { id: 'stellar', Panel: dynamic(() => import('./StellarStrategyPanel').then((m) => m.StellarStrategyPanel), { ssr: false }) },
];
