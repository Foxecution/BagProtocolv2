import { BagError, type ChainQuoter, type QuotedLeg, type QuoteOptions, type SwapRequest } from "./types.js";

const BPS = 10_000n;

/** Lowest accepted output. Never zero, because the contract refuses that. */
export function applySlippage(expectedOut: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5_000) {
    throw new BagError("INVALID_INPUT", "Slippage must be between 0 and 5,000 basis points.");
  }
  const min = (expectedOut * (BPS - BigInt(slippageBps))) / BPS;
  return min > 0n ? min : 1n;
}

/** Direct route first, then one hop through each hub. */
export function candidatePaths(tokenIn: string, tokenOut: string, hubs: readonly string[]): string[][] {
  const hops = [...new Set(hubs)].filter((h) => h !== tokenIn && h !== tokenOut);
  return [[tokenIn, tokenOut], ...hops.map((h) => [tokenIn, h, tokenOut])];
}

/** Asks every venue for every candidate route and keeps the best output. */
export async function quoteBestRoute(
  chain: ChainQuoter,
  { tokenIn, tokenOut, amountIn }: SwapRequest,
  { slippageBps = 50, maxPriceImpactBps = 500 }: QuoteOptions = {},
): Promise<QuotedLeg> {
  if (tokenIn === tokenOut) throw new BagError("INVALID_INPUT", "Cannot swap a token for itself.");
  if (amountIn <= 0n) throw new BagError("INVALID_INPUT", "Amount must be positive.");

  const tries = chain.venues.flatMap((venue) =>
    candidatePaths(tokenIn, tokenOut, chain.hubs).map(async (path) => ({
      venue,
      path,
      out: await chain.quoteRoute(venue, path, amountIn),
    })),
  );
  let best: { venue: string; path: string[]; out: bigint } | undefined;
  for (const { venue, path, out } of await Promise.all(tries)) {
    if (out !== null && out > (best?.out ?? 0n)) best = { venue, path, out };
  }
  if (!best) throw new BagError("NO_ROUTE", `No venue can swap ${tokenIn} to ${tokenOut}.`);

  const priceImpactBps = await priceImpact(chain, best, amountIn);
  if (priceImpactBps > maxPriceImpactBps) {
    throw new BagError(
      "PRICE_IMPACT",
      `This trade would move the price by ${(priceImpactBps / 100).toFixed(2)}%. Try a smaller amount.`,
    );
  }
  return {
    venue: best.venue,
    path: best.path,
    amountIn,
    expectedOut: best.out,
    minOut: applySlippage(best.out, slippageBps),
    priceImpactBps,
  };
}

/** Compares the rate with that of a trade 1,000 times smaller on the same route. */
async function priceImpact(
  chain: ChainQuoter,
  { venue, path, out }: { venue: string; path: string[]; out: bigint },
  amountIn: bigint,
): Promise<number> {
  const probe = amountIn / 1_000n;
  if (probe === 0n) return 0;
  const probeOut = await chain.quoteRoute(venue, path, probe);
  // Too small to measure: rounding would dominate the result.
  if (probeOut === null || probeOut < 1_000n) return 0;
  const loss = BPS - (out * probe * BPS) / (probeOut * amountIn);
  return loss > 0n ? Number(loss) : 0;
}
