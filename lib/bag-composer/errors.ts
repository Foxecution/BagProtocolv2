/** Some tokens have no route. `missing[].index` is the position in the request, or -1 when it does not map to one. */
export class BagComposerRouteError extends Error {
  constructor(
    public readonly missing: readonly { index: number; symbol: string }[],
    reason = 'no pool can take this trade'
  ) {
    super(missing.map((m) => `${m.symbol}: ${reason}`).join('; '));
    this.name = 'BagComposerRouteError';
  }
}

/** One swap costs more than the limit. The buyer may accept it and retry with a higher one. */
export class BagComposerPriceImpactError extends Error {
  constructor(
    public readonly impactBps: number,
    public readonly maxImpactBps: number,
    public readonly symbol: string
  ) {
    super(`${symbol}: the price impact is ${(impactBps / 100).toFixed(2)}%, above the ${(maxImpactBps / 100).toFixed(2)}% limit.`);
    this.name = 'BagComposerPriceImpactError';
  }
}
