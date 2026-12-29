import { BAG_CHAINS, isBagChain, type BagChain } from '@/lib/config/chains';
import { deployedAddress } from '@/lib/config/deployments';

// -----------------------------------------------------------------------------
// Per-chain fee settlement (contracts/RedeemSettlement.sol).
//
// RedeemSettlement takes its settlement token as a constructor argument, so the
// same contract runs on every EVM chain with a dollar stablecoin: USDG on
// Robinhood Chain, Circle's USDC on Base and Arbitrum. One deployment per chain;
// the EIP-712 domain carries the chain id, so an attestation can never settle on
// another chain even though the attestor key is the same.
//
// The older RedeemFeeRouter / CreatorRewardsVault path stays Robinhood-only.
// -----------------------------------------------------------------------------

export interface SettlementToken {
  address: `0x${string}`;
  symbol: string;
  decimals: number;
  /** The token's own read for a blocked holder: Paxos `isFrozen`, Circle `isBlacklisted`. */
  blockedCheck: 'isFrozen' | 'isBlacklisted';
}

const OVERRIDES: Record<BagChain, () => string | undefined> = {
  robinhood: () => process.env.REDEEM_SETTLEMENT_ADDRESS_TESTNET,
  base: () => process.env.REDEEM_SETTLEMENT_ADDRESS_BASE_TESTNET,
  arbitrum: () => process.env.REDEEM_SETTLEMENT_ADDRESS_ARBITRUM_TESTNET,
};

/** The token a fee-paying sale settles in on `chain`: that chain's settlement stablecoin. */
export function settlementTokenFor(chain: BagChain): SettlementToken {
  const t = BAG_CHAINS[chain].sweepOutputToken;
  return { address: t.address as `0x${string}`, symbol: t.symbol, decimals: t.decimals, blockedCheck: chain === 'robinhood' ? 'isFrozen' : 'isBlacklisted' };
}

/** RedeemSettlement's address on `chain`, or null where there is none. Read at call time. */
export function redeemSettlementAddressFor(chain: string): `0x${string}` | null {
  return isBagChain(chain) ? deployedAddress('redeemSettlement', chain, OVERRIDES[chain]()) : null;
}
