import type { PriceProvider } from '@/lib/domain/basket-protocol/pricing/provider';
import type { ExecutionResult } from '@/lib/blockchain/execution-adapter';

/**
 * What a quoted purchase would be worth in USD, for display before the buyer signs. Each asset is priced
 * on its own, so on a thin pool shared by several assets the real purchase can bring a little less.
 * Null, never a partial sum, when any part has no quote or no price.
 */
export async function quotedOutputUsd(quotes: ExecutionResult, inputDecimals: number, inputUsdPrice: string, prices: PriceProvider): Promise<number | null> {
  if (quotes.steps.length === 0) return null;
  const parts = await Promise.all(
    quotes.steps.map(async ({ step, quote }) => {
      if (step.action === 'KEEP') return (Number(step.route.inputAmountRaw) / 10 ** inputDecimals) * Number(inputUsdPrice);
      if (!quote) return null;
      const price = await prices.getPrice(step.route.outputAsset).catch(() => null);
      return price && (Number(quote.outputAmountRaw) / 10 ** quote.outputDecimals) * Number(price.price);
    }),
  );
  const total = parts.reduce<number | null>((sum, p) => (sum === null || p === null ? null : sum + p), 0);
  return total !== null && Number.isFinite(total) ? total : null;
}
