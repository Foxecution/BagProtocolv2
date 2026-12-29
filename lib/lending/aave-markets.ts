import type { BagChain } from '@/lib/config/chains';

// -----------------------------------------------------------------------------
// The Aave V3 markets BAG can deposit into. Pinned, not discovered: a token is
// only ever approved to, and a deposit only ever sent to, an address listed here.
//
// Source: @aave-dao/aave-address-book 5.4.1 (published 2026-12-23). The Base
// rows were also read back from the pool itself on 2026-12-29. Before every
// deposit the server checks the pinned aToken against the pool again
// (lib/server/aave-zap.ts), so a wrong or outdated row refuses, never misroutes.
//
// Robinhood Chain has no Aave market (none in the address book, no code at the
// known pool addresses), so Bags there have nothing to deposit into. Aave V4 on
// Base takes seven Coinbase stock tokens, but as collateral only: they earn
// nothing there, which is why they are not listed.
// -----------------------------------------------------------------------------

export interface AaveReserve {
  symbol: string;
  asset: `0x${string}`;
  aToken: `0x${string}`;
  decimals: number;
}

export interface AaveMarket {
  pool: `0x${string}`;
  reserves: readonly AaveReserve[];
}

export const AAVE_MARKETS: Partial<Record<BagChain, AaveMarket>> = {
  base: {
    pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    reserves: [
      { symbol: 'WETH', asset: '0x4200000000000000000000000000000000000006', aToken: '0xD4a0e0b9149BCee3C920d2E00b5dE09138fd8bb7', decimals: 18 },
      { symbol: 'cbETH', asset: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', aToken: '0xcf3D55c10DB69f28fD1A75Bd73f3D8A2d9c595ad', decimals: 18 },
      { symbol: 'USDbC', asset: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', aToken: '0x0a1d576f3eFeF75b330424287a95A366e8281D54', decimals: 6 },
      { symbol: 'wstETH', asset: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', aToken: '0x99CBC45ea5bb7eF3a5BC08FB1B7E56bB2442Ef0D', decimals: 18 },
      { symbol: 'USDC', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', aToken: '0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB', decimals: 6 },
      { symbol: 'weETH', asset: '0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A', aToken: '0x7C307e128efA31F540F2E2d976C995E0B65F51F6', decimals: 18 },
      { symbol: 'cbBTC', asset: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', aToken: '0xBdb9300b7CDE636d9cD4AFF00f6F009fFBBc8EE6', decimals: 8 },
      { symbol: 'ezETH', asset: '0x2416092f143378750bb29b79eD961ab195CcEea5', aToken: '0xDD5745756C2de109183c6B5bB886F9207bEF114D', decimals: 18 },
      { symbol: 'GHO', asset: '0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee', aToken: '0x067ae75628177FD257c2B1e500993e1a0baBcBd1', decimals: 18 },
      { symbol: 'wrsETH', asset: '0xEDfa23602D0EC14714057867A78d01e94176BEA0', aToken: '0x80a94C36747CF51b2FbabDfF045f6D22c1930eD1', decimals: 18 },
      { symbol: 'LBTC', asset: '0xecAc9C5F704e954931349Da37F60E39f515c11c1', aToken: '0x90072A4aA69B5Eb74984Ab823EFC5f91e90b3a72', decimals: 8 },
      { symbol: 'EURC', asset: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42', aToken: '0x90DA57E0A6C0d166Bf15764E03b83745Dc90025B', decimals: 6 },
      { symbol: 'AAVE', asset: '0x63706e401c06ac8513145b7687A14804d17f814b', aToken: '0x67EAF2BeE4384a2f84Da9Eb8105C661C123736BA', decimals: 18 },
      { symbol: 'tBTC', asset: '0x236aa50979D5f3De3Bd1Eeb40E81137F22ab794b', aToken: '0xbcFFB4B3beADc989Bd1458740952aF6EC8fBE431', decimals: 18 },
      { symbol: 'syrupUSDC', asset: '0x660975730059246A68521a3e2FBD4740173100f5', aToken: '0xD7424238CcbE7b7198Ab3cFE232e0271E22da7bd', decimals: 6 },
    ],
  },
  arbitrum: {
    pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    reserves: [
      { symbol: 'DAI', asset: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', aToken: '0x82E64f49Ed5EC1bC6e43DAD4FC8Af9bb3A2312EE', decimals: 18 },
      { symbol: 'LINK', asset: '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4', aToken: '0x191c10Aa4AF7C30e871E70C95dB0E4eb77237530', decimals: 18 },
      { symbol: 'USDC.e', asset: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', aToken: '0x625E7708f30cA75bfd92586e17077590C60eb4cD', decimals: 6 },
      { symbol: 'WBTC', asset: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', aToken: '0x078f358208685046a11C85e8ad32895DED33A249', decimals: 8 },
      { symbol: 'WETH', asset: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', aToken: '0xe50fA9b3c56FfB159cB0FCA61F5c9D750e8128c8', decimals: 18 },
      { symbol: 'USDT', asset: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', aToken: '0x6ab707Aca953eDAeFBc4fD23bA73294241490620', decimals: 6 },
      { symbol: 'AAVE', asset: '0xba5DdD1f9d7F570dc94a51479a000E3BCE967196', aToken: '0xf329e36C7bF6E5E86ce2150875a84Ce77f477375', decimals: 18 },
      { symbol: 'EURS', asset: '0xD22a58f79e9481D1a88e00c343885A588b34b68B', aToken: '0x6d80113e533a2C0fe82EaBD35f1875DcEA89Ea97', decimals: 2 },
      { symbol: 'wstETH', asset: '0x5979D7b546E38E414F7E9822514be443A4800529', aToken: '0x513c7E3a9c69cA3e22550eF58AC1C0088e918FFf', decimals: 18 },
      { symbol: 'MAI', asset: '0x3F56e0c36d275367b8C502090EDF38289b3dEa0d', aToken: '0xc45A479877e1e9Dfe9FcD4056c699575a1045dAA', decimals: 18 },
      { symbol: 'rETH', asset: '0xEC70Dcb4A1EFa46b8F2D97C310C9c4790ba5ffA8', aToken: '0x8Eb270e296023E9D92081fdF967dDd7878724424', decimals: 18 },
      { symbol: 'LUSD', asset: '0x93b346b6BC2548dA6A1E7d98E9a421B42541425b', aToken: '0x8ffDf2DE812095b1D19CB146E4c004587C0A0692', decimals: 18 },
      { symbol: 'USDC', asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', aToken: '0x724dc807b04555b71ed48a6896b6F41593b8C637', decimals: 6 },
      { symbol: 'FRAX', asset: '0x17FC002b466eEc40DaE837Fc4bE5c67993ddBd6F', aToken: '0x38d693cE1dF5AaDF7bC62595A37D667aD57922e5', decimals: 18 },
      { symbol: 'ARB', asset: '0x912CE59144191C1204E64559FE8253a0e49E6548', aToken: '0x6533afac2E7BCCB20dca161449A13A32D391fb00', decimals: 18 },
      { symbol: 'weETH', asset: '0x35751007a407ca6FEFfE80b3cB397736D2cf4dbe', aToken: '0x8437d7C167dFB82ED4Cb79CD44B7a32A1dd95c77', decimals: 18 },
      { symbol: 'GHO', asset: '0x7dfF72693f6A4149b17e7C6314655f6A9F7c8B33', aToken: '0xeBe517846d0F36eCEd99C735cbF6131e1fEB775D', decimals: 18 },
      { symbol: 'ezETH', asset: '0x2416092f143378750bb29b79eD961ab195CcEea5', aToken: '0xEA1132120ddcDDA2F119e99Fa7A27a0d036F7Ac9', decimals: 18 },
      { symbol: 'rsETH', asset: '0x4186BFC76E2E237523CBC30FD220FE055156b41F', aToken: '0x6b030Ff3FB9956B1B69f475B77aE0d3Cf2CC5aFa', decimals: 18 },
      { symbol: 'tBTC', asset: '0x6c84a8f1c29108F47a79964b5Fe888D4f4D0dE40', aToken: '0x62fC96b27a510cF4977B59FF952Dc32378Cc221d', decimals: 18 },
      { symbol: 'USDG', asset: '0x004B506865409877C9fA29bfb1ebA929984B9bbC', aToken: '0xf59036CAEBeA7dC4b86638DFA2E3C97dA9FcCd40', decimals: 6 },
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
