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

const TEST_VAULT = {
  shareDecimals: 18,
  protocol: 'BAG test vault',
  curator: 'BAG (test network)',
  risks: ['Test money only. The interest is test money BAG puts in by hand, and it stops when that runs out.'],
};

/** contracts/testnet/TestnetYieldVault.sol, deployed with scripts/deploy-yield-testnet.ts. It lends nothing. */
export const YIELD_VAULTS: readonly YieldVault[] = [
  { ...TEST_VAULT, chain: 'robinhood', address: '0x9df6b85ad16535a9F9B80d5E958B713cFd29F6cD', name: 'BAG test USDG vault', asset: { address: '0x7E955252E15c84f5768B83c41a71F9eba181802F', symbol: 'USDG', decimals: 6 }, fromBlock: 170043415, url: 'https://explorer.testnet.chain.robinhood.com/address/0x9df6b85ad16535a9F9B80d5E958B713cFd29F6cD' },
  { ...TEST_VAULT, chain: 'base', address: '0x799e66E41A4afC2DcD9e36A34c9c1942bd06f23C', name: 'BAG test USDC vault', asset: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', symbol: 'USDC', decimals: 6 }, fromBlock: 77961343, url: 'https://sepolia.basescan.org/address/0x799e66E41A4afC2DcD9e36A34c9c1942bd06f23C' },
  { ...TEST_VAULT, chain: 'arbitrum', address: '0x25b5fAc2d2052895Cba55490669Bd463Bc8Bbbce', name: 'BAG test USDC vault', asset: { address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', symbol: 'USDC', decimals: 6 }, fromBlock: 342041411, url: 'https://sepolia.arbiscan.io/address/0x25b5fAc2d2052895Cba55490669Bd463Bc8Bbbce' },
];

export function yieldVaultFor(chain: BagChain, asset: string): YieldVault | undefined {
  return YIELD_VAULTS.find((v) => v.chain === chain && v.asset.address.toLowerCase() === asset.toLowerCase());
}

/** The feature is off unless the deployment turns it on. */
export function idleYieldEnabled(): boolean {
  return process.env.NEXT_PUBLIC_IDLE_YIELD === 'true';
}
