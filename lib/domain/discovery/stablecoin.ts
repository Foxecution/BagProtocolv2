import { BAG_CHAINS, isBagChain } from '@/lib/config/chains';

/** The chain's pinned settlement stablecoin (lib/config): the only asset discovery counts as a stablecoin. */
export function isSettlementStablecoin(chain: string, address: string): boolean {
  return isBagChain(chain) && address.toLowerCase() === BAG_CHAINS[chain].sweepOutputToken.address.toLowerCase();
}
