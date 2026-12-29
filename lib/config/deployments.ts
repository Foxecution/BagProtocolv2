import type { BagChain } from './chains';

// -----------------------------------------------------------------------------
// BAG's contracts on the test networks. BAG runs on test networks only: nothing
// here, and nothing in lib/config/chains.ts, points at a main network.
//
// These public addresses are the default, so the app works without setting any of
// them. `<NAME>_<CHAIN>_TESTNET` in the environment overrides one. The variables
// used before the move to test networks had no `_TESTNET` and are not read any
// more, so a hosting account that still holds them cannot bring a main network back.
// -----------------------------------------------------------------------------

export type BagContract = 'factory' | 'strategyRegistry' | 'strategyCompositions' | 'composer' | 'redeemSettlement' | 'creatorRewardsVault';

export const DEPLOYMENTS: Record<BagChain, Partial<Record<BagContract, `0x${string}`>>> = {
  robinhood: {},
  base: {},
  arbitrum: {},
};

/** The contract's address on `chain`: `override` (the environment) when set, else the deployed one, else null. */
export function deployedAddress(contract: BagContract, chain: BagChain, override: string | undefined): `0x${string}` | null {
  return ((override?.trim() || undefined) as `0x${string}` | undefined) ?? DEPLOYMENTS[chain][contract] ?? null;
}
