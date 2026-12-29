import { erc20Abi, getAddress, parseAbi, zeroAddress, type Hex } from 'viem';
import type { AssetIdentity, AssetPrice } from '@/types/basket-protocol';
import { formatNavValue, NAV_VALUE_DECIMALS } from '../nav/nav';
import { PriceDataGapError, PriceProvider, PriceUnavailableError } from './provider';
import type { OnchainTwapConfig } from './onchain-twap-provider';
import { priceFromSqrtRatio } from './uniswap-v3-twap';

// -----------------------------------------------------------------------------
// TEST NETWORKS ONLY. The current price of the token's deepest Uniswap v3 pool
// against the chain's stablecoin or WETH, with no minimum size and no averaging,
// so that test tokens and WETH have a price at all. One trade can move such a
// price; it must never value real money, and the constructor refuses any chain
// that is not a known test network. ETH itself is priced by `ethUsd` when it answers; the pools only say how many
// test tokens an ETH buys.
//
// It answers only when onchain-twap-provider.ts, the rule for real money, has no
// pool deep enough.
// -----------------------------------------------------------------------------

/** Robinhood Chain testnet, Base Sepolia, Arbitrum Sepolia. */
export const TESTNET_CHAIN_IDS: ReadonlySet<number> = new Set([46630, 84532, 421614]);

const FEE_TIERS = [100, 500, 3000, 10000] as const;
const PRICE_TTL_MS = 15_000;
const ONE = BigInt(10) ** BigInt(NAV_VALUE_DECIMALS);
const WETH_UNIT = BigInt(10) ** BigInt(18);

const POOL_ABI = parseAbi([
  'function getPool(address, address, uint24) view returns (address)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
]);

interface SpotPool {
  pool: Hex;
  /** Quote token the pool holds, raw. */
  held: bigint;
  /** Quote tokens per whole token, scaled by NAV_VALUE_DECIMALS. */
  price: bigint;
}

/** A pool with this many dollars in it is priced from directly. */
const USABLE_DOLLARS = BigInt(5) * ONE;

export class PoolSpotPriceProvider implements PriceProvider {
  private readonly prices = new Map<string, { at: number; value: Promise<AssetPrice> }>();
  private readonly now: () => number;

  /** `ethUsd`: what ETH is worth outside these pools. Test network dollar pools misprice it many times over. */
  constructor(private readonly config: OnchainTwapConfig & { chainId: number; ethUsd?: () => Promise<{ price: string; source: string }> }) {
    if (!TESTNET_CHAIN_IDS.has(config.chainId)) throw new Error(`Pool spot prices are for test networks only, not chain ${config.chainId}.`);
    this.now = config.now ?? Date.now;
  }

  async getPrice(asset: AssetIdentity): Promise<AssetPrice> {
    if (asset.chain !== this.config.chain) throw new PriceDataGapError(asset, 'pool-spot', 'another chain');
    const token = getAddress(asset.address.toLowerCase() === zeroAddress ? this.config.weth : asset.address);
    const hit = this.prices.get(token);
    if (hit && this.now() - hit.at < PRICE_TTL_MS) return { ...(await hit.value), asset };
    const entry = {
      at: this.now(),
      value: this.read(asset, token).catch((err) => {
        throw err instanceof PriceUnavailableError ? err : new PriceUnavailableError(asset, 'SOURCE_UNAVAILABLE');
      }),
    };
    this.prices.set(token, entry);
    entry.value.catch(() => {
      if (this.prices.get(token) === entry) this.prices.delete(token);
    });
    return entry.value;
  }

  private async read(asset: AssetIdentity, token: Hex): Promise<AssetPrice> {
    const { client, weth, stable } = this.config;
    const timestamp = new Date(this.now()).toISOString();
    if (token === getAddress(stable.address)) return { asset, price: '1', quoteCurrency: 'USD', timestamp, source: `peg:${stable.symbol}` };

    const decimals = Number(await client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }));
    const isWeth = token === getAddress(weth);
    if (isWeth && this.config.ethUsd) {
      const eth = await this.config.ethUsd().catch(() => null);
      if (eth) return { asset, price: eth.price, quoteCurrency: 'USD', timestamp, source: eth.source };
    }
    const [dollar, ether, wethPrice] = await Promise.all([
      this.deepest(token, decimals, getAddress(stable.address), stable.decimals),
      isWeth ? null : this.deepest(token, decimals, getAddress(weth), 18),
      // Only a token with a WETH pool needs it; without a price for WETH such a pool says nothing in dollars.
      isWeth ? null : this.getPrice({ chain: asset.chain, address: getAddress(weth) }).then(
        (p) => ({ usd: parsePrice(p.price), source: p.source }),
        (err) => {
          if (err instanceof PriceDataGapError) return null;
          throw err;
        }
      ),
    ]);

    // A pool against the stablecoin says the price itself; one against WETH says it through what ETH is worth here, which
    // test networks get wrong. It wins unless it is nearly empty; then the pool holding more dollars does.
    const heldInDollar = dollar ? (dollar.held * ONE) / BigInt(10) ** BigInt(stable.decimals) : BigInt(0);
    const heldInEther = ether && wethPrice ? (ether.held * wethPrice.usd) / WETH_UNIT : BigInt(0);
    const answer = (price: bigint, source: string): AssetPrice => {
      if (price <= BigInt(0)) throw new PriceDataGapError(asset, 'pool-spot', 'the pool price rounds to zero');
      return { asset, price: formatNavValue(price, NAV_VALUE_DECIMALS), quoteCurrency: 'USD', timestamp, source };
    };
    if (ether && wethPrice && heldInDollar < USABLE_DOLLARS && heldInEther > heldInDollar) return answer((ether.price * wethPrice.usd) / ONE, `uniswap-v3-spot:${ether.pool.toLowerCase()}:WETH|${wethPrice.source}`);
    if (dollar) return answer(dollar.price, `uniswap-v3-spot:${dollar.pool.toLowerCase()}:${stable.symbol}`);
    throw new PriceDataGapError(asset, 'pool-spot', 'no pool with liquidity');
  }

  /** The pool of `token` and `quote` that holds the most `quote`, among those with liquidity at the current price. */
  private async deepest(token: Hex, tokenDecimals: number, quote: Hex, quoteDecimals: number): Promise<SpotPool | null> {
    const { client, factory } = this.config;
    const pools = await Promise.all(
      FEE_TIERS.map(async (fee): Promise<SpotPool | null> => {
        const pool = await client.readContract({ address: factory, abi: POOL_ABI, functionName: 'getPool', args: [token, quote, fee] });
        if (pool === zeroAddress) return null;
        const [held, liquidity, slot0] = await Promise.all([
          client.readContract({ address: quote, abi: erc20Abi, functionName: 'balanceOf', args: [pool] }),
          client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity' }),
          client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' }),
        ]);
        if (liquidity === BigInt(0) || held === BigInt(0) || slot0[0] === BigInt(0)) return null;
        return { pool, held, price: priceFromSqrtRatio(slot0[0], BigInt(token) < BigInt(quote), tokenDecimals, quoteDecimals, NAV_VALUE_DECIMALS) };
      })
    );
    return pools.reduce<SpotPool | null>((best, p) => (p && (!best || p.held > best.held) ? p : best), null);
  }
}

function parsePrice(price: string): bigint {
  const [whole, fraction = ''] = price.split('.');
  return BigInt(whole) * ONE + BigInt(fraction.slice(0, NAV_VALUE_DECIMALS).padEnd(NAV_VALUE_DECIMALS, '0') || '0');
}
