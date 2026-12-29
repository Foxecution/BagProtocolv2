import { formatUnits, parseAbi, parseUnits } from 'viem';
import { PriceProvider } from '@/lib/domain/basket-protocol/pricing/provider';
import { CoinGeckoPriceProvider } from '@/lib/domain/basket-protocol/pricing/coingecko-provider';
import { MockPriceProvider } from '@/lib/domain/basket-protocol/pricing/mock-provider';
import { ChainId } from '@/types/basket-protocol';
import { parseRobinhoodPricePools, RobinhoodTwapPriceProvider } from '@/lib/domain/basket-protocol/pricing/robinhood-twap-provider';
import { ROBINHOOD_REWARD_TOKEN, UNISWAP_V3_FACTORY_ADDRESS } from '@/lib/config/robinhood-chain';
import { getRobinhoodPublicClient } from '@/lib/blockchain/robinhood-public-client';
import { ChainlinkFeedPriceProvider, parseChainlinkFeeds } from '@/lib/domain/basket-protocol/pricing/chainlink-feed-provider';
import { RobinhoodApiPriceProvider, RobinhoodStockApi } from '@/lib/domain/basket-protocol/pricing/robinhood-stock-api';
import { BagPriceRouter } from '@/lib/domain/basket-protocol/pricing/bag-price-router';
import { OnchainFirstPriceProvider, OnchainTwapPriceProvider } from '@/lib/domain/basket-protocol/pricing/onchain-twap-provider';
import { COMPOSER_VENUES, OWN_COMPOSER_CHAINS, type OwnComposerChain } from '@/lib/bag-composer/config';
import { createRouteQuoter } from '@/lib/bag-composer/quoter';
import { findRoutes } from '@/lib/bag-composer/router';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { BAG_CHAINS } from '@/lib/config/chains';
import { PoolSpotPriceProvider } from '@/lib/domain/basket-protocol/pricing/pool-spot-provider';

// -----------------------------------------------------------------------------
// Phase 18 — the ONLY place production code may obtain a `PriceProvider`.
// Every route/service that prices real money (purchase-preview,
// purchase-execution, bag-nav) must call `getPriceProvider()` here instead
// of importing `MockPriceProvider` directly. This is what makes
// "MockPriceProvider can't run in production" an enforced invariant rather
// than a convention: `PRICE_PROVIDER=mock` is only honored outside
// production, and this module throws at first use (fail fast, not fail
// silent) if that guard would otherwise be bypassed.
// -----------------------------------------------------------------------------

let cachedProvider: PriceProvider | null = null;
let cachedDisplayProvider: PriceProvider | null = null;

/**
 * Spread limit for DISPLAY-only valuation (TVL, position value, NAV history).
 * Robinhood's stock-token quotes widen a lot while US markets are closed (an
 * 8% spread is normal overnight); the purchase/redeem limit (500 bps) would
 * then make a whole Bag's TVL unknown. Money paths never use this.
 */
export const DISPLAY_MAX_SPREAD_BPS = 2500;
let cachedStockApi: RobinhoodStockApi | null = null;

/** Process-wide Robinhood Stock Token API client, so the registry cache, the 15 s price cache and the 60 req/s limiter are shared by pricing and the quotes route. */
export function getRobinhoodStockApi(): RobinhoodStockApi {
  // Robinhood's list covers the main network. The test network's stocks are BAG's own (lib/config/test-tokens.ts) and
  // are priced from their pools, so they must not stop when that service cannot be reached.
  if (!cachedStockApi) cachedStockApi = new RobinhoodStockApi({ registryOptional: true });
  return cachedStockApi;
}

function optionalInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer.`);
  return n;
}

export class MockPriceProviderInProductionError extends Error {
  constructor() {
    super(
      'PRICE_PROVIDER=mock is set but NODE_ENV=production. Refusing to start a real-money price path on mock/deterministic prices.'
    );
    this.name = 'MockPriceProviderInProductionError';
  }
}

function buildProvider(options: { maxSpreadBps?: number } = {}): PriceProvider {
  const isProduction = process.env.NODE_ENV === 'production';
  const explicitMock = process.env.PRICE_PROVIDER === 'mock';

  if (explicitMock) {
    if (isProduction) throw new MockPriceProviderInProductionError();
    return new MockPriceProvider();
  }

  // One router for every chain (bag-price-router.ts, docs/PRICE_AND_DATA_LAYER.md):
  //   Stock Tokens → Robinhood /rhj/prices (× multiplier), verified by Chainlink when a feed is configured
  //   crypto       → Uniswap v3 TWAP of its deepest dollar pool; without one deep enough, the current price of its
  //                  deepest pool (test networks only, pool-spot-provider.ts). A fallback only when neither has a pool:
  //                  Robinhood → Uniswap v3 TWAP (configured pools); other chains →
  //                  CoinGecko only if CRYPTO_PRICE_FALLBACK=coingecko
  const client = getRobinhoodPublicClient();
  const twap = new RobinhoodTwapPriceProvider({
    client,
    factoryAddress: UNISWAP_V3_FACTORY_ADDRESS,
    usdg: { address: ROBINHOOD_REWARD_TOKEN.address, decimals: ROBINHOOD_REWARD_TOKEN.decimals },
    pools: parseRobinhoodPricePools(process.env.ROBINHOOD_PRICE_POOLS),
    windowSeconds: optionalInt('ROBINHOOD_TWAP_WINDOW_SECONDS'),
  });
  const cryptoFallbacks: Partial<Record<ChainId, PriceProvider>> = { robinhood: twap };
  if (process.env.CRYPTO_PRICE_FALLBACK === 'coingecko') {
    const coingecko = new CoinGeckoPriceProvider({ apiKey: process.env.COINGECKO_API_KEY });
    for (const chain of ['base', 'arbitrum'] as const) cryptoFallbacks[chain] = coingecko;
  }
  const api = getRobinhoodStockApi();
  const chainlinkMaxAge = optionalInt('ROBINHOOD_CHAINLINK_MAX_AGE_SECONDS');
  const apiMaxAge = optionalInt('ROBINHOOD_API_MAX_AGE_SECONDS');
  return new BagPriceRouter({
    stockApi: api,
    stockPrices: new RobinhoodApiPriceProvider({
      api,
      maxAgeMs: apiMaxAge === undefined ? undefined : apiMaxAge * 1000,
      maxSpreadBps: options.maxSpreadBps ?? optionalInt('ROBINHOOD_API_MAX_SPREAD_BPS'),
    }),
    chainlink: new ChainlinkFeedPriceProvider({
      client,
      feeds: parseChainlinkFeeds(process.env.ROBINHOOD_CHAINLINK_FEEDS),
      maxAgeMs: chainlinkMaxAge === undefined ? undefined : chainlinkMaxAge * 1000,
    }),
    crypto: onchainPrices(),
    cryptoFallbacks,
    usdgAddress: ROBINHOOD_REWARD_TOKEN.address,
    maxDeviationBps: optionalInt('ROBINHOOD_PRICE_MAX_DEVIATION_BPS'),
  });
}

const ETH_USD_TTL_MS = 60_000;
const ethUsdCache = new Map<OwnComposerChain, { at: number; value: Promise<EthUsd> }>();
type EthUsd = { price: string; source: string };

/**
 * What a dollar of ETH costs on this test network. Its dollar pools disagree with the market and with each other
 * (from 1,500 to 14,000 dollars), so ETH is worth what BAG's own route pays for it there: a position is then worth what it
 * cost, and the price impact guard compares like with like. Chainlink's real price stands in when there is no route.
 */
function ethUsd(chain: OwnComposerChain): Promise<EthUsd> {
  const hit = ethUsdCache.get(chain);
  if (hit && Date.now() - hit.at < ETH_USD_TTL_MS) return hit.value;
  const entry = { at: Date.now(), value: routeEthUsd(chain).catch(() => chainlinkEthUsd()) };
  ethUsdCache.set(chain, entry);
  entry.value.catch(() => ethUsdCache.delete(chain));
  return entry.value;
}

async function routeEthUsd(chain: OwnComposerChain): Promise<EthUsd> {
  const venues = COMPOSER_VENUES[chain];
  const dollar = parseUnits('1', BAG_CHAINS[chain].sweepOutputToken.decimals);
  const quote = createRouteQuoter(getChainPublicClient(chain), venues);
  const [plan] = await findRoutes({ chain, venues, quote, maxParts: 1 }, [{ tokenIn: venues.stable, tokenOut: venues.weth, amountIn: dollar }]);
  if (!plan) throw new Error(`no route from the stablecoin to ETH on ${chain}`);
  // 18 decimals of ETH and 8 of price: 1 / (out / 1e18).
  return { price: formatUnits(parseUnits('1', 26) / plan.amountOut, 8), source: 'bag-route:one-dollar-of-eth' };
}

/** Chainlink's ETH / USD on Base Sepolia. It serves all three networks: Robinhood's has no feed. */
const ETH_USD_FEED = '0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1';
const ETH_USD_MAX_AGE_MS = 24 * 60 * 60_000;

async function chainlinkEthUsd(): Promise<EthUsd> {
  const abi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)']);
  const [, answer, , updatedAt] = await getChainPublicClient('base').readContract({ address: ETH_USD_FEED, abi, functionName: 'latestRoundData' });
  if (answer <= BigInt(0) || Date.now() - Number(updatedAt) * 1000 > ETH_USD_MAX_AGE_MS) throw new Error('the ETH / USD feed is stale');
  return { price: formatUnits(answer, 8), source: `chainlink:${ETH_USD_FEED.toLowerCase()}` };
}

function onchainPrices(): PriceProvider {
  const configs = OWN_COMPOSER_CHAINS.map((chain) => {
    const { chainId, sweepOutputToken } = BAG_CHAINS[chain];
    const { weth, stable, factories } = COMPOSER_VENUES[chain];
    return { chain, chainId, client: getChainPublicClient(chain), factory: factories[0].factory, weth, stable: { ...sweepOutputToken, address: stable } };
  });
  return new OnchainFirstPriceProvider(
    Object.fromEntries(configs.map((c) => [c.chain, new OnchainTwapPriceProvider(c)])),
    Object.fromEntries(configs.map((c) => [c.chain, new PoolSpotPriceProvider({ ...c, ethUsd: () => ethUsd(c.chain) })]))
  );
}

/** Returns the process-wide `PriceProvider` for all real-money code paths. Memoized so the providers' caches are actually shared across calls within one server process/request lifecycle. */
export function getPriceProvider(): PriceProvider {
  if (!cachedProvider) cachedProvider = buildProvider();
  return cachedProvider;
}

/**
 * Same router as `getPriceProvider()` but with the wider DISPLAY_MAX_SPREAD_BPS
 * stock-quote spread limit (the mid price is still used). ONLY for showing
 * value — Bag TVL, a holder's position value, NAV snapshots. Purchases,
 * redemptions and their previews must keep using `getPriceProvider()`.
 */
export function getDisplayPriceProvider(): PriceProvider {
  if (!cachedDisplayProvider) {
    const configured = optionalInt('ROBINHOOD_API_MAX_SPREAD_BPS');
    cachedDisplayProvider = buildProvider({ maxSpreadBps: Math.max(configured ?? 0, DISPLAY_MAX_SPREAD_BPS) });
  }
  return cachedDisplayProvider;
}

/** Test-only: clears the memoized provider so tests can rebuild it under different env vars. Never call from production code. */
export function __resetPriceProviderForTests(): void {
  cachedProvider = null;
  cachedDisplayProvider = null;
  cachedStockApi = null;
}
