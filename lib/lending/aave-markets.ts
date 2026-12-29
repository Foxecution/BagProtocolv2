import type { BagChain } from '@/lib/config/chains';

// -----------------------------------------------------------------------------
// The Aave V3 markets BAG can deposit into. Pinned, not discovered: a token is
// only ever approved to, and a deposit only ever sent to, an address listed here.
//
// Source: read from the pools themselves on 2026-12-29 (the asset list, aTokens and
// decimals of each). Before every deposit the server checks the pinned aToken against
// the pool again (lib/server/aave-zap.ts), so a wrong or outdated row refuses, never
// misroutes.
//
// These are Aave's test markets. On Base Sepolia Aave lists its OWN test USDC, not
// Circle's, so a Bag holding Circle's test USDC has no market there. The Arbitrum
// Sepolia pool is an older build without `multicall`: one token per transaction. Its
// WETH is not the one Uniswap uses there, so only USDC is listed. Robinhood Chain has
// no Aave market.
// -----------------------------------------------------------------------------

export interface AaveReserve {
  symbol: string;
  asset: `0x${string}`;
  aToken: `0x${string}`;
  decimals: number;
}

export interface AaveMarket {
  pool: `0x${string}`;
  /**
   * False for an older pool build without `multicall` and virtual balances: a zap there is one token per
   * transaction, and what can be withdrawn is the pool's plain token balance.
   */
  multicall: boolean;
  reserves: readonly AaveReserve[];
}

export const AAVE_MARKETS: Partial<Record<BagChain, AaveMarket>> = {
  base: {
    pool: '0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27',
    multicall: true,
    reserves: [
      { symbol: 'WETH', asset: '0x4200000000000000000000000000000000000006', aToken: '0x73a5bB60b0B0fc35710DDc0ea9c407031E31Bdbb', decimals: 18 },
      { symbol: 'USDC', asset: '0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f', aToken: '0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC', decimals: 6 },
      { symbol: 'USDT', asset: '0x0a215D8ba66387DCA84B284D18c3B4ec3de6E54a', aToken: '0xcE3CAae5Ed17A7AafCEEbc897DE843fA6CC0c018', decimals: 6 },
      { symbol: 'WBTC', asset: '0x54114591963CF60EF3aA63bEfD6eC263D98145a4', aToken: '0x47Db195BAf46898302C06c31bCF46c01C64ACcF9', decimals: 8 },
      { symbol: 'cbETH', asset: '0xD171b9694f7A2597Ed006D41f7509aaD4B485c4B', aToken: '0x9Fd6d1DBAd7c052e0c43f46df36eEc6a68814B63', decimals: 18 },
      { symbol: 'LINK', asset: '0x810D46F9a9027E28F9B01F75E2bdde839dA61115', aToken: '0x0aD46dE765522399d7b25B438b230A894d72272B', decimals: 18 },
    ],
  },
  arbitrum: {
    pool: '0xBfC91D59fdAA134A4ED45f7B584cAf96D7792Eff',
    multicall: false,
    reserves: [
      { symbol: 'USDC', asset: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', aToken: '0x460b97BD498E1157530AEb3086301d5225b91216', decimals: 6 },
    ],
  },
};

export function aaveMarket(chain: string): AaveMarket | null {
  return Object.prototype.hasOwnProperty.call(AAVE_MARKETS, chain) ? (AAVE_MARKETS[chain as BagChain] ?? null) : null;
}

export function aaveReserve(chain: string, asset: string): AaveReserve | null {
  const a = asset.toLowerCase();
  return aaveMarket(chain)?.reserves.find((r) => r.asset.toLowerCase() === a) ?? null;
}
