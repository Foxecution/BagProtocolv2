import { arbitrumSepolia, baseSepolia, type Chain } from 'viem/chains';
import { defineChain } from 'viem';
import {
  ROBINHOOD_CHAIN_ID,
  ROBINHOOD_EXPLORER_URL,
  ROBINHOOD_NATIVE_CURRENCY,
  ROBINHOOD_PUBLIC_RPC_URL,
  ROBINHOOD_REWARD_TOKEN,
  ROBINHOOD_WETH_ADDRESS,
} from './robinhood-chain';

// -----------------------------------------------------------------------------
// The ONE place BAG's EVM chains are described. Everything chain-specific
// (chain id, native token, explorer, which RPC providers exist, which asset
// types live there) is read from here; nothing else re-types these values.
//
// BAG runs on TEST NETWORKS ONLY: Robinhood Chain testnet, Base Sepolia and
// Arbitrum Sepolia (and Stellar testnet, lib/config/stellar.ts). The names
// 'robinhood', 'base' and 'arbitrum' stay as they are, because bag.json and the
// database use them; what they point at is a test network. Tokens there are
// worth nothing. lib/config/__tests__/testnets-only.test.ts fails if a main
// network comes back.
//
// RPC providers per chain (resolved in lib/blockchain/rpc/endpoints.ts):
//   1. primary   — `<CHAIN>_TESTNET_RPC_URL`, else an Alchemy URL built from
//                  ALCHEMY_API_KEY + `alchemyNetwork`
//   2. secondary — `<CHAIN>_TESTNET_RPC_URL_SECONDARY` (e.g. QuickNode)
//   3. public    — `publicRpcUrls`, run by the chain's operator
// -----------------------------------------------------------------------------

export const BAG_CHAINS_LIST = ['robinhood', 'base', 'arbitrum'] as const;
export type BagChain = (typeof BAG_CHAINS_LIST)[number];

export type BagAssetType = 'CRYPTO' | 'STOCK_TOKEN';

export interface BagChainConfig {
  chain: BagChain;
  chainId: number;
  name: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  explorerUrl: string;
  /** Alchemy network slug: https://<slug>.g.alchemy.com/v2/<key> */
  alchemyNetwork: string;
  /** Public RPC endpoints run by the chain's operator (last-resort fallback). */
  publicRpcUrls: readonly string[];
  supportedAssetTypes: readonly BagAssetType[];
  viemChain: Chain;
  /**
   * The chain's canonical wrapped native token (WETH). Non-null means a
   * buyer may pay for a Bag with the chain's native token: WETH is the price
   * identity that values the native payment in USD (lib/server/payment-value.ts),
   * never a token the purchase touches. Null: native payments are off there.
   */
  wrappedNativeAddress: string | null;
  /**
   * The stablecoin a wallet sweep sells into on this chain (Swap page, lib/server/wallet-holdings.ts):
   * test USDG on Robinhood Chain, Circle's test USDC on Arbitrum and Base.
   */
  sweepOutputToken: { address: string; symbol: string; decimals: number };
}

const ROBINHOOD_NATIVE = { name: 'Ether', ...ROBINHOOD_NATIVE_CURRENCY };

const robinhoodViemChain = defineChain({
  id: ROBINHOOD_CHAIN_ID,
  name: 'Robinhood Chain Testnet',
  nativeCurrency: ROBINHOOD_NATIVE,
  rpcUrls: { default: { http: [ROBINHOOD_PUBLIC_RPC_URL] } },
  blockExplorers: { default: { name: 'Blockscout', url: ROBINHOOD_EXPLORER_URL } },
});

export const BAG_CHAINS: Record<BagChain, BagChainConfig> = {
  arbitrum: {
    chain: 'arbitrum',
    chainId: arbitrumSepolia.id,
    name: 'Arbitrum Sepolia',
    nativeCurrency: arbitrumSepolia.nativeCurrency,
    explorerUrl: arbitrumSepolia.blockExplorers.default.url,
    alchemyNetwork: 'arb-sepolia',
    publicRpcUrls: arbitrumSepolia.rpcUrls.default.http,
    supportedAssetTypes: ['CRYPTO'],
    viemChain: arbitrumSepolia,
    // The WETH that Uniswap's published Arbitrum Sepolia deployment uses.
    wrappedNativeAddress: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73',
    sweepOutputToken: { address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', symbol: 'USDC', decimals: 6 },
  },
  base: {
    chain: 'base',
    chainId: baseSepolia.id,
    name: 'Base Sepolia',
    nativeCurrency: baseSepolia.nativeCurrency,
    explorerUrl: baseSepolia.blockExplorers.default.url,
    alchemyNetwork: 'base-sepolia',
    publicRpcUrls: baseSepolia.rpcUrls.default.http,
    supportedAssetTypes: ['CRYPTO'],
    viemChain: baseSepolia as unknown as Chain,
    // WETH predeploy (OP Stack).
    wrappedNativeAddress: '0x4200000000000000000000000000000000000006',
    sweepOutputToken: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', symbol: 'USDC', decimals: 6 },
  },
  robinhood: {
    chain: 'robinhood',
    chainId: ROBINHOOD_CHAIN_ID,
    name: 'Robinhood Chain Testnet',
    nativeCurrency: ROBINHOOD_NATIVE,
    explorerUrl: ROBINHOOD_EXPLORER_URL,
    alchemyNetwork: 'robinhood-testnet',
    publicRpcUrls: [ROBINHOOD_PUBLIC_RPC_URL],
    supportedAssetTypes: ['CRYPTO', 'STOCK_TOKEN'],
    viemChain: robinhoodViemChain,
    wrappedNativeAddress: ROBINHOOD_WETH_ADDRESS,
    sweepOutputToken: { address: ROBINHOOD_REWARD_TOKEN.address, symbol: ROBINHOOD_REWARD_TOKEN.symbol, decimals: ROBINHOOD_REWARD_TOKEN.decimals },
  },
};

export function isBagChain(value: string): value is BagChain {
  return (BAG_CHAINS_LIST as readonly string[]).includes(value);
}

export function bagChainByChainId(chainId: number): BagChainConfig | undefined {
  return Object.values(BAG_CHAINS).find((c) => c.chainId === chainId);
}
