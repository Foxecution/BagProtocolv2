import { getAddress, isAddress, zeroAddress, type Hex } from 'viem';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { UNISWAP_V3_FACTORY_ADDRESS } from '@/lib/config/robinhood-chain';

// -----------------------------------------------------------------------------
// Where BAG's own composer runs and which pools it may use (docs/BAG_COMPOSER.md).
//
// A chain uses the own engine as soon as its BAG_COMPOSER_ADDRESS_<CHAIN> is set,
// and then never asks LI.FI for a route or a transaction on that chain. Unset:
// that chain keeps LI.FI exactly as before. That one variable is also the way back.
//
// Venue addresses are the operators' published deployments:
//   Uniswap v3/v4   developers.uniswap.org/docs/protocols/{v3,v4}/deployments
//   Slipstream      github.com/aerodrome-finance/slipstream README, "Deployments"
// scripts/deploy-bag-composer.ts checks each of them on chain before deploying.
// -----------------------------------------------------------------------------

export const OWN_COMPOSER_CHAINS = ['robinhood', 'base'] as const satisfies readonly BagChain[];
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
const SLIPSTREAM_TICK_SPACINGS = [1, 10, 50, 100, 200, 2000] as const;

export const COMPOSER_VENUES: Record<OwnComposerChain, ComposerVenues> = {
  robinhood: {
    weth: getAddress(BAG_CHAINS.robinhood.wrappedNativeAddress!),
    stable: getAddress(BAG_CHAINS.robinhood.sweepOutputToken.address),
    poolManager: getAddress('0x8366a39cc670b4001a1121b8f6a443a643e40951'),
    factories: [{ name: 'uniswap-v3', factory: UNISWAP_V3_FACTORY_ADDRESS, byTickSpacing: false, tiers: UNISWAP_V3_TIERS }],
  },
  base: {
    weth: getAddress(BAG_CHAINS.base.wrappedNativeAddress!),
    stable: getAddress(BAG_CHAINS.base.sweepOutputToken.address),
    poolManager: getAddress('0x498581ff718922c3f8e6a244956af099b2652b2b'),
    factories: [
      { name: 'uniswap-v3', factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', byTickSpacing: false, tiers: UNISWAP_V3_TIERS },
      { name: 'slipstream', factory: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A', byTickSpacing: true, tiers: SLIPSTREAM_TICK_SPACINGS },
      { name: 'slipstream-2', factory: '0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a', byTickSpacing: true, tiers: SLIPSTREAM_TICK_SPACINGS },
      { name: 'slipstream-3', factory: '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef', byTickSpacing: true, tiers: SLIPSTREAM_TICK_SPACINGS },
    ],
  },
};

/** The hookless v4 pools a pair is normally opened with. Others come from data/bag-composer-pools.json. */
export const V4_STANDARD_POOLS: readonly { fee: number; tickSpacing: number }[] = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
];

/** v4 hooks reviewed for use, by lowercase address. A hook can change what a swap pays, so none is used unreviewed. */
export const ALLOWED_V4_HOOKS: Record<OwnComposerChain, readonly string[]> = { robinhood: [], base: [] };

export function isOwnComposerChain(chain: string): chain is OwnComposerChain {
  return (OWN_COMPOSER_CHAINS as readonly string[]).includes(chain);
}

/** The BagComposer in use on `chain`, or null when that chain still routes through LI.FI. A malformed address throws. */
export function ownComposerAddress(chain: string): Hex | null {
  if (!isOwnComposerChain(chain)) return null;
  const name = `BAG_COMPOSER_ADDRESS_${chain.toUpperCase()}`;
  const value = process.env[name]?.trim();
  if (!value) return null;
  if (!isAddress(value, { strict: false }) || value.toLowerCase() === zeroAddress) throw new Error(`${name} is not a contract address.`);
  return getAddress(value);
}

/**
 * What the flows that need "a composer" check for on `chain`: a value when one is available. LI.FI's needs its API
 * key; BAG's own needs none, so the placeholder only says it is there and is never sent anywhere.
 */
export function composerApiKey(chain: string, lifiApiKey: string | undefined = process.env.LIFI_API_KEY): string | undefined {
  return ownComposerAddress(chain) ? 'bag-composer' : lifiApiKey || undefined;
}
