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
  robinhood: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xbbb4bf0c238211542b31412d25b6eb082fff2b5f',
    composer: '0x3e992b4a5ce1ec89044cf04c3069ce529c90b7a7',
    redeemSettlement: '0x365c0ffc243ebb2245f134eb42493d52bd462ce4',
  },
  base: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xa9b751cdd875f4833b5f91235c053d9e9f48ef67',
    composer: '0xe9a418d072d545d882ab3f2a647cfbbec6e8f8be',
  },
  arbitrum: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xbbb4bf0c238211542b31412d25b6eb082fff2b5f',
    composer: '0x3e992b4a5ce1ec89044cf04c3069ce529c90b7a7',
  },
};

/** The contract's address on `chain`: `override` (the environment) when set, else the deployed one, else null. */
export function deployedAddress(contract: BagContract, chain: BagChain, override: string | undefined): `0x${string}` | null {
  return ((override?.trim() || undefined) as `0x${string}` | undefined) ?? DEPLOYMENTS[chain][contract] ?? null;
}
