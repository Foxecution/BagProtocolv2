import { createPublicClient, defineChain, getAddress, http, type Hex, type PublicClient } from 'viem';
import { CHAINS } from '../../packages/stellar-bridge/src/index';
import { createRouteQuoter } from '../bag-composer/quoter';
import type { RouteSearch } from '../bag-composer/router';
import { COMPOSER_TESTNETS, type ComposerTestnetName } from '../bag-composer/testnets';
import { DEPLOYMENTS } from '../config/deployments';
import { BridgeRouterError, type NetworkId } from './types';

export type EvmId = Exclude<NetworkId, 'stellar'>;
export const isEvm = (id: NetworkId): id is EvmId => id !== 'stellar';

// LayerZero's EndpointV2 and its number for each network, read on chain on 2026-12-29.
const ENDPOINT: Hex = '0x6EDCE65403992e310A62460808c4b910D972f10f';
const EVM = {
  base: { name: 'Base Sepolia', testnet: 'base-sepolia', endpoint: ENDPOINT, eid: 40245 },
  arbitrum: { name: 'Arbitrum Sepolia', testnet: 'arbitrum-sepolia', endpoint: ENDPOINT, eid: 40231 },
  robinhood: { name: 'Robinhood Chain testnet', testnet: 'robinhood-testnet', endpoint: '0x3aCAAf60502791D199a5a5F0B173D78229eBFe32', eid: 40451 },
} as const satisfies Record<EvmId, { name: string; testnet: ComposerTestnetName; endpoint: Hex; eid: number }>;

export const nameOf = (id: NetworkId): string => (isEvm(id) ? EVM[id].name : 'Stellar testnet');

export interface EvmNetwork {
  id: EvmId;
  chainId: number;
  endpoint: Hex;
  eid: number;
  stable: Hex;
  weth: Hex;
  composer: Hex;
  courier: Hex;
  /** Buys a basket as the money arrives. Only where Circle delivers. */
  landing: Hex | null;
  client: PublicClient;
  search: RouteSearch;
}

const open = new Map<EvmId, EvmNetwork>();
export function evm(id: EvmId): EvmNetwork {
  let found = open.get(id);
  if (!found) {
    const { testnet, endpoint, eid } = EVM[id];
    const { chainId, rpcUrl, venues } = COMPOSER_TESTNETS[testnet];
    const { composer, courier, landing } = DEPLOYMENTS[id];
    if (!composer || !courier) throw new BridgeRouterError(`BAG's contracts are not on ${nameOf(id)}.`);
    const chain = defineChain({ id: chainId, name: testnet, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
    const client = createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 4 }) }) as PublicClient;
    found = {
      id, chainId, endpoint, eid, client, stable: getAddress(venues.stable), weth: getAddress(venues.weth),
      composer: getAddress(composer), courier: getAddress(courier), landing: landing ? getAddress(landing) : null,
      search: { chain: id, venues, quote: createRouteQuoter(client, venues), maxParts: 1 },
    };
    open.set(id, found);
  }
  return found;
}

/** The network in Circle's CCTP, or null where Circle has none. */
export const cctpChain = (id: NetworkId) => (id === 'robinhood' ? null : CHAINS.testnet[id]);
