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
  { id: 'robinhood', Panel: dynamic(() => import('./EvmStrategyPanel').then((m) => m.RobinhoodStrategyPanel), { ssr: false }) },
  { id: 'base', Panel: dynamic(() => import('./EvmStrategyPanel').then((m) => m.BaseStrategyPanel), { ssr: false }) },
  { id: 'arbitrum', Panel: dynamic(() => import('./EvmStrategyPanel').then((m) => m.ArbitrumStrategyPanel), { ssr: false }) },
  { id: 'stellar', Panel: dynamic(() => import('./StellarStrategyPanel').then((m) => m.StellarStrategyPanel), { ssr: false }) },
];

/** The entry to show for a chosen network: the first one when Octopus is not there yet. */
export const octopusNetwork = (network: AppNetwork) => OCTOPUS_NETWORKS.find((n) => n.id === network) ?? OCTOPUS_NETWORKS[0];
