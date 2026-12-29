import type { BagChain } from './chains';

// -----------------------------------------------------------------------------
// Lending vaults BAG may offer for money that waits (OPTIONAL feature). An outside
// protocol: every entry is an ERC-4626 vault run by someone else. The user holds the
// vault's shares in their own wallet, so removing an entry here only hides it; the
// user can always withdraw at the vault itself.
//
// `scripts/check-yield-vaults.ts` compares every entry with the chain.
// Known protocol fact: Morpho V2 vaults return 0 from maxWithdraw/maxRedeem by design.
// -----------------------------------------------------------------------------

export interface YieldVault {
  chain: BagChain;
  address: `0x${string}`;
  name: string;
  asset: { address: `0x${string}`; symbol: string; decimals: number };
  /** Decimals of the vault SHARE token (not of the asset). */
  shareDecimals: number;
  /** A block no later than the vault's first event: where a search of its history starts. */
  fromBlock: number;
  protocol: string;
  curator: string;
  url: string;
  /** What the user should know before depositing, in plain words. */
  risks: string[];
}

/** Empty until a test vault is deployed on the test networks. */
export const YIELD_VAULTS: readonly YieldVault[] = [];

export function yieldVaultFor(chain: BagChain, asset: string): YieldVault | undefined {
  return YIELD_VAULTS.find((v) => v.chain === chain && v.asset.address.toLowerCase() === asset.toLowerCase());
}

/** The feature is off unless the deployment turns it on. */
export function idleYieldEnabled(): boolean {
  return process.env.NEXT_PUBLIC_IDLE_YIELD === 'true';
}
