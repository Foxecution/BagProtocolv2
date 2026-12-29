import type { Hex } from 'viem';
import type { ComposerVenues } from './config';

// Where BagComposer can be tried without real money (scripts/testnet-composer.ts). The app itself never reads this.
//
// Base Sepolia and Arbitrum Sepolia: Uniswap's published deployments (developers.uniswap.org). Uniswap publishes none
// for the Robinhood Chain testnet; what is listed there was found on chain on 2026-12-29: its v4 PoolManager is at
// the mainnet address, and the v3 factory is the one behind the busiest WETH/USDG pool.

const V3_TIERS = [100, 500, 3000, 10000] as const;

export interface ComposerTestnet {
  chainId: number;
  rpcUrl: string;
  explorer: string;
  venues: ComposerVenues;
}

const uniswapV3 = (factory: Hex) => [{ name: 'uniswap-v3', factory, byTickSpacing: false, tiers: V3_TIERS }];

export const COMPOSER_TESTNETS = {
  'robinhood-testnet': {
    chainId: 46630,
    rpcUrl: 'https://rpc.testnet.chain.robinhood.com',
    explorer: 'https://explorer.testnet.chain.robinhood.com',
    venues: {
      weth: '0x7943e237c7F95DA44E0301572D358911207852Fa',
      stable: '0x7E955252E15c84f5768B83c41a71F9eba181802F',
      poolManager: '0x8366a39CC670B4001A1121B8F6A443A643e40951',
      factories: uniswapV3('0xE8C912D1EAd9B8F47bB3a145e85bd2E570Cc37D5'),
    },
  },
  'base-sepolia': {
    chainId: 84532,
    rpcUrl: 'https://sepolia.base.org',
    explorer: 'https://sepolia.basescan.org',
    venues: {
      weth: '0x4200000000000000000000000000000000000006',
      stable: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      poolManager: '0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408',
      factories: uniswapV3('0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24'),
    },
  },
  'arbitrum-sepolia': {
    chainId: 421614,
    rpcUrl: 'https://sepolia-rollup.arbitrum.io/rpc',
    explorer: 'https://sepolia.arbiscan.io',
    venues: {
      weth: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73',
      stable: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
      poolManager: '0xFB3e0C6F74eB1a21CC1Da29aeC80D2Dfe6C9a317',
      factories: uniswapV3('0x248AB79Bbb9bC29bB72f7Cd42F17e054Fc40188e'),
    },
  },
} as const satisfies Record<string, ComposerTestnet>;

export type ComposerTestnetName = keyof typeof COMPOSER_TESTNETS;

export const isComposerTestnet = (name: string): name is ComposerTestnetName => Object.hasOwn(COMPOSER_TESTNETS, name);
