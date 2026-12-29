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

export const YIELD_VAULTS: readonly YieldVault[] = [
  {
    chain: 'base',
    address: '0xbeef0e0834849aCC03f0089F01f4F1Eeb06873C9',
    name: 'Steakhouse Prime USDC',
    asset: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 },
    shareDecimals: 18,
    fromBlock: 37_404_640,
    protocol: 'Morpho',
    curator: 'Steakhouse Financial',
    url: 'https://app.morpho.org/base/vault/0xbeef0e0834849aCC03f0089F01f4F1Eeb06873C9/steakhouse-prime-usdc',
    risks: ['Lent against cbBTC, cbETH, WETH and wstETH. A sharp crash in these could cause a loss.'],
  },
  {
    chain: 'robinhood',
    address: '0xBeEff033F34C046626B8D0A041844C5d1A5409dd',
    name: 'Steakhouse USDG',
    asset: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG', decimals: 6 },
    shareDecimals: 18,
    fromBlock: 22_721,
    protocol: 'Morpho',
    curator: 'Steakhouse Financial',
    url: 'https://app.morpho.org/robinhood-chain/vault/0xBeEff033F34C046626B8D0A041844C5d1A5409dd/steakhouse-usdg',
    risks: [
      'Mostly lent against USDe and syrupUSDG, which are riskier than BTC or ETH collateral. If they lose their peg, the vault can lose money.',
      'Only about a tenth of the vault could be withdrawn at once when last checked (December 2026), so a withdrawal can be delayed in a rush.',
    ],
  },
];

export function yieldVaultFor(chain: BagChain, asset: string): YieldVault | undefined {
  return YIELD_VAULTS.find((v) => v.chain === chain && v.asset.address.toLowerCase() === asset.toLowerCase());
}

/** The feature is off unless the deployment turns it on. */
export function idleYieldEnabled(): boolean {
  return process.env.NEXT_PUBLIC_IDLE_YIELD === 'true';
}
