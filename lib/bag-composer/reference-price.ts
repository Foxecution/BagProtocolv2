import { erc20Abi, type Hex, type PublicClient } from 'viem';
import type { OwnComposerChain } from './config';

// A second opinion on a route. The round trip (router.ts) sees thin pools; it cannot see a deep pool that is simply
// mispriced. BAG's own price router can, when it has a price for both tokens. It only ever makes the engine stricter:
// no price, or a slow one, and the round trip decides alone, so no outside service can stop a trade.

const TIMEOUT_MS = 3_000;
const decimalsCache = new Map<string, number>();

async function decimalsOf(client: PublicClient, chain: string, token: Hex): Promise<number> {
  const key = `${chain}:${token.toLowerCase()}`;
  const hit = decimalsCache.get(key);
  if (hit !== undefined) return hit;
  const value = Number(await client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }));
  decimalsCache.set(key, value);
  return value;
}

/** How far the output is worth less than the input, in bps, at BAG's prices. 0 when it is worth more; null when either price is unknown. */
export async function referenceImpactBps(
  client: PublicClient,
  chain: OwnComposerChain,
  swap: { tokenIn: Hex; tokenOut: Hex; amountIn: bigint },
  amountOut: bigint
): Promise<number | null> {
  const value = async (token: Hex, amount: bigint) => {
    const { getPriceProvider } = await import('@/lib/server/price-provider');
    const { paymentAssetUsdPrice } = await import('@/lib/server/payment-value');
    const [decimals, price] = await Promise.all([decimalsOf(client, chain, token), paymentAssetUsdPrice({ chain, address: token }, getPriceProvider())]);
    return (Number(amount) / 10 ** decimals) * Number(price);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), TIMEOUT_MS)));
    const values = await Promise.race([Promise.all([value(swap.tokenIn, swap.amountIn), value(swap.tokenOut, amountOut)]), timeout]);
    if (!values || !(values[0] > 0) || !Number.isFinite(values[1])) return null;
    return Math.max(0, Math.round(10000 * (1 - values[1] / values[0])));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
