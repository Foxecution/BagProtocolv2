import { BAG_CHAINS, BAG_CHAINS_LIST, type BagChain } from './chains';

/** Every network BAG runs on, in the order the app lists them: the EVM chains (chains.ts) and Stellar (stellar.ts). */
export const APP_NETWORKS_LIST = [...BAG_CHAINS_LIST, 'stellar'] as const;
export type AppNetwork = (typeof APP_NETWORKS_LIST)[number];

export const networkName = (id: AppNetwork): string => (id === 'stellar' ? 'Stellar Testnet' : BAG_CHAINS[id].name);

export const isAppNetwork = (v: unknown): v is AppNetwork => (APP_NETWORKS_LIST as readonly unknown[]).includes(v);
export const isEvmNetwork = (id: AppNetwork): id is BagChain => id !== 'stellar';
