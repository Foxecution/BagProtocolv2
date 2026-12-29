import { Pool } from 'pg';
import { createWalletClient, keccak256, parseAbi, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BAG_CHAINS } from '@/lib/config/chains';
import { UNISWAP_QUOTER_V2_ADDRESS, UNISWAP_ROUTER_ADDRESS, UNISWAP_V3_FACTORY_ADDRESS } from '@/lib/config/robinhood-chain';
import { getChainPublicClient, getChainTransport } from '@/lib/blockchain/rpc/clients';
import { getPriceProvider } from '@/lib/server/price-provider';
import { toProtocolPrice } from '@/lib/domain/basket-protocol/pricing/price-precision';
import { v3RouteFinder, type RouteFinder } from '@/lib/dca/keeper/chain';
import { routeSearch } from '@/lib/bag-composer/compose';
import { isOwnComposerChain } from '@/lib/bag-composer/config';
import { composerRouteFinder } from '@/lib/dca/composer-route';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { feedPrices } from '@/lib/rebalance/keeper';
import { FEED_MAX_AGE_SECONDS, type AutomationConfig, type ExecutorConfig } from './config';
import { AutomationStore } from './store';

// What automation needs from the outside for one chain: RPC, the route search of the executor's venue, the bot's key.

export interface AutomationChain {
  config: AutomationConfig;
  publicClient: PublicClient<Transport, Chain | undefined>;
  /** Null: the bot looks and simulates but sends nothing (AUTOMATION_SEND is not true). */
  walletClient: WalletClient<Transport, Chain | undefined, Account> | null;
  /** Routes for an executor's adapter; null when its venue is not one BAG can route on. */
  routesFor(swapRouter: Hex): RouteFinder | null;
  /** USD (18 decimals) of one native coin, or null. */
  nativeUsd(): Promise<bigint | null>;
  maxRunCostWei: bigint | null;
}

const EXECUTOR = parseAbi([
  'function adapter() view returns (address)',
  'function swapRouter() view returns (address)',
  'function bagFactory() view returns (address)',
  'function strategyRegistry() view returns (address)',
  'function chainLabel() view returns (string)',
]);

export interface ExecutorFacts {
  adapter: Hex;
  swapRouter: Hex;
  bagFactory: Hex;
  strategyRegistry: Hex;
}

/** Reads the executor and refuses one whose code is not the reviewed build or that is labelled for another chain. */
export async function readExecutor(pc: PublicClient<Transport, Chain | undefined>, chain: string, executor: ExecutorConfig): Promise<ExecutorFacts> {
  const get = <N extends 'adapter' | 'swapRouter' | 'bagFactory' | 'strategyRegistry' | 'chainLabel'>(functionName: N) => pc.readContract({ address: executor.address, abi: EXECUTOR, functionName });
  const [code, adapter, swapRouter, bagFactory, strategyRegistry, label] = await Promise.all([
    pc.getCode({ address: executor.address }),
    get('adapter'),
    get('swapRouter'),
    get('bagFactory'),
    get('strategyRegistry'),
    get('chainLabel'),
  ]);
  if (keccak256(code ?? '0x') !== executor.codeHash) throw new Error(`the executor at ${executor.address} is not the reviewed build`);
  if (label !== chain) throw new Error(`the executor at ${executor.address} is for ${label}, not ${chain}`);
  return { adapter: adapter as Hex, swapRouter: swapRouter as Hex, bagFactory: bagFactory as Hex, strategyRegistry: strategyRegistry as Hex };
}

function keeperAccount(config: AutomationConfig): Account | null {
  if (process.env.AUTOMATION_SEND !== 'true') return null;
  const key = process.env.AUTOMATION_KEEPER_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('AUTOMATION_SEND is true but AUTOMATION_KEEPER_PRIVATE_KEY is not a private key.');
  const account = privateKeyToAccount(key as Hex);
  if (account.address.toLowerCase() !== config.keeper) throw new Error('AUTOMATION_KEEPER_PRIVATE_KEY is not the key of AUTOMATION_KEEPER_ADDRESS.');
  return account;
}

export function automationChain(config: AutomationConfig): AutomationChain {
  const publicClient = getChainPublicClient(config.chain) as unknown as PublicClient<Transport, Chain | undefined>;
  const account = keeperAccount(config);
  const cap = process.env.AUTOMATION_MAX_RUN_COST_WEI?.trim();
  return {
    config,
    publicClient,
    walletClient: account ? createWalletClient({ account, chain: BAG_CHAINS[config.chain].viemChain, transport: getChainTransport(config.chain) }) : null,
    routesFor(swapRouter) {
      if (UNISWAP_QUOTER_V2_ADDRESS && config.chain === 'robinhood' && swapRouter.toLowerCase() === UNISWAP_ROUTER_ADDRESS?.toLowerCase()) {
        return v3RouteFinder(publicClient, { quoter: UNISWAP_QUOTER_V2_ADDRESS, v3Factory: UNISWAP_V3_FACTORY_ADDRESS });
      }
      // Otherwise the executor trades through BagComposer. A wrong guess cannot trade: its route data does not decode.
      return isOwnComposerChain(config.chain) ? composerRouteFinder(routeSearch(config.chain, publicClient as PublicClient)) : null;
    },
    async nativeUsd() {
      const weth = BAG_CHAINS[config.chain].wrappedNativeAddress;
      if (!weth) return null;
      // The feed a rebalance values the Bag by, when it has one for ETH: cost and gain in the same money.
      const feed = config.rebalanceFeeds[weth.toLowerCase()];
      if (feed) {
        const prices = await feedPrices(publicClient, [feed], FEED_MAX_AGE_SECONDS, BigInt(Math.floor(Date.now() / 1000)));
        return prices && prices[0] / BigInt(10) ** BigInt(18);
      }
      try {
        return toProtocolPrice((await getPriceProvider().getPrice({ chain: config.chain, address: weth })).price, 18);
      } catch {
        return null;
      }
    },
    maxRunCostWei: cap && /^\d+$/.test(cap) ? BigInt(cap) : null,
  };
}

let store: AutomationStore | null = null;
let migrated: Promise<void> | null = null;

/** The automation database (AUTOMATION_DATABASE_URL), its schema up to date. */
export async function automationStore(): Promise<AutomationStore> {
  if (!store) {
    const connectionString = process.env.AUTOMATION_DATABASE_URL;
    if (!connectionString) throw new Error('AUTOMATION_DATABASE_URL is not set.');
    const pool = new Pool({ connectionString, max: 3, idleTimeoutMillis: 10_000 });
    pool.on('error', () => undefined); // a dropped idle connection is replaced on the next query
    store = new AutomationStore(pool);
  }
  const current = store;
  migrated ??= current.migrate().then(() => new PostgresKeeperStore(current.pool).migrate()).catch((e) => {
    migrated = null;
    throw e;
  });
  await migrated;
  return store;
}
