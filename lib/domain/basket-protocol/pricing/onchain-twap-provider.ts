import { erc20Abi, getAddress, parseAbi, zeroAddress, type Hex, type PublicClient } from 'viem';
import type { AssetIdentity, AssetPrice, ChainId } from '@/types/basket-protocol';
import { formatNavValue, NAV_VALUE_DECIMALS } from '../nav/nav';
import { PriceDataGapError, PriceProvider, PriceUnavailableError } from './provider';
import { DEFAULT_MAX_PRICE_AGE_MS } from './staleness';
import { getSqrtRatioAtTick, meanTickFromCumulatives, priceFromSqrtRatio } from './uniswap-v3-twap';

// -----------------------------------------------------------------------------
// Crypto prices read from the chain itself: the 30-minute average of the deepest Uniswap v3 pool between the asset
// and the chain's dollar stablecoin. No service is asked and none can stop it.
//
// The pool is found, not configured, so it has to earn trust:
//   - it comes from the chain's fixed Uniswap factory;
//   - it holds at least MIN_POOL_DOLLARS of the stablecoin;
//   - it has 30 minutes of history, and its price now is within
//     MAX_SPOT_DEVIATION_BPS of that average. A sudden move, real or forced,
//     gives no price rather than a wrong one.
// No such pool → PriceDataGapError (another source may answer). A pool that
// disagrees with itself, or a node that cannot be read → PriceUnavailableError.
//
// The stablecoin counts as one dollar, as everywhere in BAG; a depeg is not seen.
// -----------------------------------------------------------------------------

export const MIN_POOL_DOLLARS = 100_000;
export const MAX_SPOT_DEVIATION_BPS = 300;
const WINDOW_SECONDS = 1800;
const FEE_TIERS = [100, 500, 3000, 10000] as const;
const POOL_CHOICE_TTL_MS = 10 * 60_000;
const PRICE_TTL_MS = 15_000;

const POOL_ABI = parseAbi([
  'function getPool(address, address, uint24) view returns (address)',
  'function liquidity() view returns (uint128)',
  'function observe(uint32[]) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
]);

export interface OnchainTwapConfig {
  chain: ChainId;
  client: Pick<PublicClient, 'readContract' | 'getBlock'>;
  factory: Hex;
  weth: Hex;
  stable: { address: Hex; symbol: string; decimals: number };
  now?: () => number;
}

export class OnchainTwapPriceProvider implements PriceProvider {
  private readonly pools = new Map<string, { at: number; pool: Hex | null; decimals: number }>();
  private readonly prices = new Map<string, { at: number; value: Promise<AssetPrice> }>();
  private readonly now: () => number;

  constructor(private readonly config: OnchainTwapConfig) {
    this.now = config.now ?? Date.now;
  }

  async getPrice(asset: AssetIdentity): Promise<AssetPrice> {
    if (asset.chain !== this.config.chain) throw new PriceDataGapError(asset, 'onchain', 'another chain');
    // ETH and WETH are the same money.
    const token = getAddress(asset.address.toLowerCase() === zeroAddress ? this.config.weth : asset.address);
    const hit = this.prices.get(token);
    if (hit && this.now() - hit.at < PRICE_TTL_MS) return { ...(await hit.value), asset };
    const entry = { at: this.now(), value: this.read(asset, token) };
    this.prices.set(token, entry);
    entry.value.catch(() => {
      if (this.prices.get(token) === entry) this.prices.delete(token);
    });
    return entry.value;
  }

  private async read(asset: AssetIdentity, token: Hex): Promise<AssetPrice> {
    try {
      return await this.readPool(asset, token);
    } catch (err) {
      if (err instanceof PriceUnavailableError) throw err;
      throw new PriceUnavailableError(asset, 'SOURCE_UNAVAILABLE');
    }
  }

  private async readPool(asset: AssetIdentity, token: Hex): Promise<AssetPrice> {
    const { client, stable } = this.config;
    const block = await client.getBlock({ blockTag: 'latest' });
    if (this.now() - Number(block.timestamp) * 1000 > DEFAULT_MAX_PRICE_AGE_MS) throw new PriceUnavailableError(asset, 'STALE_QUOTE');
    const timestamp = new Date(Number(block.timestamp) * 1000).toISOString();
    if (token === getAddress(stable.address)) return { asset, price: '1', quoteCurrency: 'USD', timestamp, source: `peg:${stable.symbol}` };

    const { pool, decimals } = await this.poolFor(token);
    if (!pool) throw new PriceDataGapError(asset, 'onchain', `no ${stable.symbol} pool deep enough`);
    const [[cumulatives], slot0] = await Promise.all([
      client.readContract({ address: pool, abi: POOL_ABI, functionName: 'observe', args: [[WINDOW_SECONDS, 0]] }).catch((err: Error) => {
        // Uniswap answers "OLD" when a pool has not recorded this far back.
        if (/\bOLD\b/.test(err.message)) throw new PriceDataGapError(asset, 'onchain', 'pool history too short');
        throw err;
      }),
      client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' }),
    ]);
    const mean = getSqrtRatioAtTick(meanTickFromCumulatives(cumulatives[0], cumulatives[1], WINDOW_SECONDS));
    const priceAt = (sqrt: bigint) => priceFromSqrtRatio(sqrt, BigInt(token) < BigInt(stable.address), decimals, stable.decimals, NAV_VALUE_DECIMALS);
    const [average, spot] = [priceAt(mean), priceAt(slot0[0])];
    if (average <= BigInt(0) || spot <= BigInt(0)) throw new PriceUnavailableError(asset);
    const gap = average > spot ? average - spot : spot - average;
    if (gap * BigInt(10000) > average * BigInt(MAX_SPOT_DEVIATION_BPS)) throw new PriceUnavailableError(asset, 'SOURCES_DISAGREE');
    return { asset, price: formatNavValue(average, NAV_VALUE_DECIMALS), quoteCurrency: 'USD', timestamp, source: `uniswap-v3-twap:${pool.toLowerCase()}:${WINDOW_SECONDS}s:${stable.symbol}` };
  }

  /** The pool with the most liquidity at the current price among those that hold enough dollars. */
  private async poolFor(token: Hex): Promise<{ pool: Hex | null; decimals: number }> {
    const hit = this.pools.get(token);
    if (hit && this.now() - hit.at < POOL_CHOICE_TTL_MS) return hit;
    const { client, factory, stable } = this.config;
    const decimals = Number(await client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }));
    const minimum = BigInt(MIN_POOL_DOLLARS) * BigInt(10) ** BigInt(stable.decimals);
    const candidates = await Promise.all(
      FEE_TIERS.map(async (fee) => {
        const pool = await client.readContract({ address: factory, abi: POOL_ABI, functionName: 'getPool', args: [token, stable.address, fee] });
        if (pool === zeroAddress) return null;
        const [dollars, liquidity] = await Promise.all([
          client.readContract({ address: stable.address, abi: erc20Abi, functionName: 'balanceOf', args: [pool] }),
          client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity' }),
        ]);
        return dollars >= minimum && liquidity > BigInt(0) ? { pool, liquidity } : null;
      })
    );
    const best = candidates.filter((c) => c !== null).sort((a, b) => (a.liquidity > b.liquidity ? -1 : 1))[0];
    const chosen = { at: this.now(), pool: best?.pool ?? null, decimals };
    this.pools.set(token, chosen);
    return chosen;
  }
}

/** The averaged price where a deep pool gives one; `second` only for a token without such a pool. */
export class OnchainFirstPriceProvider implements PriceProvider {
  constructor(
    private readonly onchain: Partial<Record<ChainId, PriceProvider>>,
    private readonly second: Partial<Record<ChainId, PriceProvider>>
  ) {}

  async getPrice(asset: AssetIdentity): Promise<AssetPrice> {
    const own = this.onchain[asset.chain];
    if (!own) throw new PriceDataGapError(asset, 'onchain', 'no price source on this chain');
    try {
      return await own.getPrice(asset);
    } catch (err) {
      const second = this.second[asset.chain];
      if (!(err instanceof PriceDataGapError) || !second) throw err;
      const p = await second.getPrice(asset);
      return { ...p, source: `${p.source}|fallback:${err.source}-data-gap` };
    }
  }
}
