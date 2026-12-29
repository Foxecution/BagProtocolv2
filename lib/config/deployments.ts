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

export type BagContract = 'factory' | 'strategyRegistry' | 'strategyCompositions' | 'composer' | 'redeemSettlement' | 'creatorRewardsVault' | 'arrival' | 'courier' | 'landing' | 'steps';

export const DEPLOYMENTS: Record<BagChain, Partial<Record<BagContract, `0x${string}`>>> = {
  robinhood: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xbbb4bf0c238211542b31412d25b6eb082fff2b5f',
    composer: '0x3e992b4a5ce1ec89044cf04c3069ce529c90b7a7',
    redeemSettlement: '0x365c0ffc243ebb2245f134eb42493d52bd462ce4',
    arrival: '0xfd65f9151b4e556988b52599de0b15c798ce7b1a',
    courier: '0x1f2be002dc5fb00d9e8a0efac7f75e3ce920a3fd',
    steps: '0xdcec5f26b4fc2d8b02e78f1fa9ae0686e3066e5d',
  },
  base: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xa9b751cdd875f4833b5f91235c053d9e9f48ef67',
    composer: '0xe9a418d072d545d882ab3f2a647cfbbec6e8f8be',
    redeemSettlement: '0x02d31803f6443ad8029973129855989acd1eb637',
    arrival: '0x8f1ddec24737c6c2597def05974e8bc1331f60d0',
    courier: '0x70441461a3bc68f4c9dfb6b499a0f8aee4bbba5e',
    landing: '0x8e12ca92f39dbab25bc0f13aecc61c08f6cad0ef',
    steps: '0xdcec5f26b4fc2d8b02e78f1fa9ae0686e3066e5d',
  },
  arbitrum: {
    factory: '0x9576538b89f3c3bf52645a4047509b0523ff9cbc',
    strategyRegistry: '0xa6f5d71891101caa95c1b6a28d3b43bd7a240cd3',
    strategyCompositions: '0xbbb4bf0c238211542b31412d25b6eb082fff2b5f',
    composer: '0x3e992b4a5ce1ec89044cf04c3069ce529c90b7a7',
    redeemSettlement: '0x8212274cec7c3c15b04dce30e8a11b73afba945d',
    arrival: '0x0d058d7f386cca5ae2300f25946b95631d44a7c7',
    courier: '0x0ddbb51876aad8f489ddeeaf59784689e075f732',
    landing: '0xf9360f3be34dc60d338bcec1b35314cdd54a9e52',
    steps: '0xdcec5f26b4fc2d8b02e78f1fa9ae0686e3066e5d',
  },
};

/** The contract's address on `chain`: `override` (the environment) when set, else the deployed one, else null. */
export function deployedAddress(contract: BagContract, chain: BagChain, override: string | undefined): `0x${string}` | null {
  return ((override?.trim() || undefined) as `0x${string}` | undefined) ?? DEPLOYMENTS[chain][contract] ?? null;
}
