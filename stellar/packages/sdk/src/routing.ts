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
  /** Prices before any earlier leg, so that the impact counts those legs too. */
  untouched: ChainQuoter = chain,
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

  const priceImpactBps = await priceImpact(untouched, best, amountIn);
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

const pairKey = (venue: string, a: string, b: string) => [venue, a, b].join(">");

/** Quotes as if `sold` had already been swapped: per venue and pair, how much was sold into it. */
function after(chain: ChainQuoter, sold: ReadonlyMap<string, bigint>): ChainQuoter {
  return {
    venues: chain.venues,
    hubs: chain.hubs,
    async quoteRoute(venue, path, amountIn) {
      const before = path.slice(1).map((token, i) => sold.get(pairKey(venue, path[i]!, token)) ?? 0n);
      if (before.every((b) => b === 0n)) return chain.quoteRoute(venue, path, amountIn);
      let amount = amountIn;
      for (let i = 0; i < before.length; i++) {
        const hop = [path[i]!, path[i + 1]!];
        // What selling both amounts at once pays, less what the earlier one took. This leaves out that the earlier
        // fee stays in the pool, which is worth about a hundredth of a percent at most: well inside the slippage.
        const [all, taken] = await Promise.all([
          chain.quoteRoute(venue, hop, before[i]! + amount),
          before[i]! > 0n ? chain.quoteRoute(venue, hop, before[i]!) : 0n,
        ]);
        if (all === null || taken === null || all <= taken) return null;
        amount = all - taken;
      }
      return amount;
    },
  };
}

/**
 * Best routes for swaps that run one after the other in one transaction. A swap that meets an earlier one in a pool
 * gets the price that one leaves behind. Null requests are kept as null.
 */
export function quoteInOrder(chain: ChainQuoter, requests: readonly SwapRequest[], options?: QuoteOptions): Promise<QuotedLeg[]>;
export function quoteInOrder(chain: ChainQuoter, requests: readonly (SwapRequest | null)[], options?: QuoteOptions): Promise<(QuotedLeg | null)[]>;
export async function quoteInOrder(chain: ChainQuoter, requests: readonly (SwapRequest | null)[], options?: QuoteOptions): Promise<(QuotedLeg | null)[]> {
  // Most swaps never meet, so all are quoted at once and only those that do are quoted again.
  const alone = await Promise.all(requests.map((r) => r && quoteBestRoute(chain, r, options)));
  const sold = new Map<string, bigint>();
  const legs: (QuotedLeg | null)[] = [];
  for (const [i, request] of requests.entries()) {
    let leg = alone[i]!;
    if (!request || !leg) {
      legs.push(null);
      continue;
    }
    const { venue, path } = leg;
    if (path.slice(1).some((token, j) => sold.has(pairKey(venue, path[j]!, token)))) {
      leg = await quoteBestRoute(after(chain, sold), request, options, chain);
    }
    legs.push(leg);
    // How much this leg sells into each pair of its route.
    let amount = leg.amountIn;
    for (let j = 0; j + 1 < leg.path.length; j++) {
      const hop = [leg.path[j]!, leg.path[j + 1]!];
      const key = pairKey(leg.venue, hop[0]!, hop[1]!);
      const last = j + 2 === leg.path.length;
      const next = last ? 0n : ((await after(chain, sold).quoteRoute(leg.venue, hop, amount)) ?? 0n);
      sold.set(key, (sold.get(key) ?? 0n) + amount);
      amount = next;
    }
  }
  return legs;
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
