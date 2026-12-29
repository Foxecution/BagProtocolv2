import type { Hex } from 'viem';
import { BAG_CHAINS, isBagChain, type BagChain } from '@/lib/config/chains';
import { AUTOMATION_DEPLOYMENTS, TESTNET_PRICE_FEEDS } from './deployments';
import { parseChainlinkFeeds } from '@/lib/domain/basket-protocol/pricing/chainlink-feed-provider';

// -----------------------------------------------------------------------------
// Automatic buying (BagDcaExecutor) and rebalancing (BagRebalanceExecutor):
// what is switched on, per chain. Everything is OFF until the keeper address
// and the database are set, and the bot sends nothing until AUTOMATION_SEND=true. docs/AUTOMATION.md.
// -----------------------------------------------------------------------------

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export interface ExecutorConfig {
  address: Hex;
  /** keccak256 of the reviewed executor's runtime code on this chain. */
  codeHash: Hex;
}

export interface AutomationConfig {
  chain: BagChain;
  chainId: number;
  /** The bot's address: the `allowedCaller` owners sign for. */
  keeper: Hex;
  /** The stablecoin DCA spends and rebalancing passes through. */
  stable: { address: Hex; symbol: string; decimals: number };
  dca: ExecutorConfig | null;
  rebalance: ExecutorConfig | null;
  /** asset (lowercase) → Chainlink token/USD feed, the second check of automatic buying. */
  feeds: Record<string, Hex>;
  /** The feeds rebalancing judges every run by: `feeds`, or the pool prices of BAG's test tokens when there are none. */
  rebalanceFeeds: Record<string, Hex>;
}

type Env = Record<string, string | undefined>;

function executor(env: Env, name: 'DCA' | 'REBALANCE', chain: BagChain): ExecutorConfig | null {
  const address = env[`${name}_EXECUTOR_ADDRESS_${chain.toUpperCase()}`]?.trim();
  const codeHash = env[`${name}_EXECUTOR_CODE_HASH_${chain.toUpperCase()}`]?.trim();
  if (!address && !codeHash) return AUTOMATION_DEPLOYMENTS[chain][name];
  return address && codeHash && ADDRESS_RE.test(address) && HASH_RE.test(codeHash) ? { address: address.toLowerCase() as Hex, codeHash: codeHash.toLowerCase() as Hex } : null;
}

/** Null when nothing automatic is available on this chain. */
export function automationConfig(chain: string, env: Env = process.env): AutomationConfig | null {
  if (!isBagChain(chain)) return null;
  const keeper = env.AUTOMATION_KEEPER_ADDRESS?.trim();
  if (!keeper || !ADDRESS_RE.test(keeper) || !env.AUTOMATION_DATABASE_URL) return null;
  const dca = executor(env, 'DCA', chain);
  const { chainId, sweepOutputToken } = BAG_CHAINS[chain];
  const feeds = parseChainlinkFeeds(chain === 'robinhood' ? env.ROBINHOOD_CHAINLINK_FEEDS : env[`CHAINLINK_FEEDS_${chain.toUpperCase()}`]);
  const rebalanceFeeds = Object.keys(feeds).length > 0 ? feeds : TESTNET_PRICE_FEEDS[chain];
  const rebalance = executor(env, 'REBALANCE', chain);
  if (!dca && !rebalance) return null;
  return { chain, chainId, keeper: keeper.toLowerCase() as Hex, stable: { ...sweepOutputToken, address: sweepOutputToken.address as Hex }, dca, rebalance, feeds, rebalanceFeeds };
}

export function automationChains(env: Env = process.env): AutomationConfig[] {
  return (Object.keys(BAG_CHAINS) as BagChain[]).map((c) => automationConfig(c, env)).filter((c): c is AutomationConfig => c !== null);
}

/** Oldest Chainlink answer a run accepts: stock and major crypto feeds update at least daily. */
export const FEED_MAX_AGE_SECONDS = 90_000;
