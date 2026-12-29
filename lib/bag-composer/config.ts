import { getAddress, isAddress, zeroAddress, type Hex } from 'viem';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { deployedAddress } from '@/lib/config/deployments';
import { UNISWAP_V3_FACTORY_ADDRESS } from '@/lib/config/robinhood-chain';

// -----------------------------------------------------------------------------
// Where BAG's own composer runs and which pools it may use (docs/BAG_COMPOSER.md).
//
// It is the only engine: BAG runs on test networks (lib/config/chains.ts), and no
// outside router serves those. A chain without a deployed BagComposer cannot trade.
//
// Venue addresses on Base Sepolia and Arbitrum Sepolia are Uniswap's published
// deployments (developers.uniswap.org/docs/protocols/{v3,v4}/deployments). Those on
// the Robinhood Chain testnet were found on chain (lib/config/robinhood-chain.ts).
// scripts/deploy-bag-composer.ts checks each of them on chain before deploying.
// -----------------------------------------------------------------------------

export const OWN_COMPOSER_CHAINS = ['robinhood', 'base', 'arbitrum'] as const satisfies readonly BagChain[];
export type OwnComposerChain = (typeof OWN_COMPOSER_CHAINS)[number];

export const V4_VENUE = 255;

export interface VenueFactory {
  name: string;
  factory: Hex;
  byTickSpacing: boolean;
  /** Fee tiers (or tick spacings) tried on this factory. */
  tiers: readonly number[];
}

export interface ComposerVenues {
  weth: Hex;
  /** The stablecoin most pools are quoted in; with WETH, the tokens a two- or three-pool route goes through. */
  stable: Hex;
  poolManager: Hex;
  /** Order is part of the deployed contract: a hop names its factory by index. */
  factories: readonly VenueFactory[];
}

const UNISWAP_V3_TIERS = [100, 500, 3000, 10000] as const;

const uniswapV3 = (factory: Hex): VenueFactory[] => [{ name: 'uniswap-v3', factory, byTickSpacing: false, tiers: UNISWAP_V3_TIERS }];

export const COMPOSER_VENUES: Record<OwnComposerChain, ComposerVenues> = {
  robinhood: venuesOf('robinhood', '0x8366a39cc670b4001a1121b8f6a443a643e40951', UNISWAP_V3_FACTORY_ADDRESS),
  base: venuesOf('base', '0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408', '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24'),
  arbitrum: venuesOf('arbitrum', '0xFB3e0C6F74eB1a21CC1Da29aeC80D2Dfe6C9a317', '0x248AB79Bbb9bC29bB72f7Cd42F17e054Fc40188e'),
};

function venuesOf(chain: OwnComposerChain, poolManager: Hex, v3Factory: Hex): ComposerVenues {
  return {
    weth: getAddress(BAG_CHAINS[chain].wrappedNativeAddress!),
    stable: getAddress(BAG_CHAINS[chain].sweepOutputToken.address),
    poolManager: getAddress(poolManager),
    factories: uniswapV3(getAddress(v3Factory)),
  };
}

/** The hookless v4 pools a pair is normally opened with. Others come from data/bag-composer-pools.json. */
export const V4_STANDARD_POOLS: readonly { fee: number; tickSpacing: number }[] = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
];

/** v4 hooks reviewed for use, by lowercase address. A hook can change what a swap pays, so none is used unreviewed. */
export const ALLOWED_V4_HOOKS: Record<OwnComposerChain, readonly string[]> = { robinhood: [], base: [], arbitrum: [] };

export function isOwnComposerChain(chain: string): chain is OwnComposerChain {
  return (OWN_COMPOSER_CHAINS as readonly string[]).includes(chain);
}

/** The BagComposer in use on `chain`, or null when none is deployed there: the chain cannot trade then. A malformed address throws. */
export function ownComposerAddress(chain: string): Hex | null {
  if (!isOwnComposerChain(chain)) return null;
  const name = `BAG_COMPOSER_ADDRESS_${chain.toUpperCase()}_TESTNET`;
  const value = deployedAddress('composer', chain, process.env[name]);
  if (!value) return null;
  if (!isAddress(value, { strict: false }) || value.toLowerCase() === zeroAddress) throw new Error(`${name} is not a contract address.`);
  return getAddress(value);
}

/**
 * What the flows that need "a composer" check for on `chain`: a value when BagComposer is deployed there. It needs no
 * API key, so the value only says it is there and is never sent anywhere.
 */
export function composerApiKey(chain: string): string | undefined {
  return ownComposerAddress(chain) ? 'bag-composer' : undefined;
}
