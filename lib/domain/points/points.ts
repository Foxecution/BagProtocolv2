import { CREATOR_POINTS_PER_USD, HOLDING_POINTS_PER_USD_DAY } from '@/lib/config/points';
import { parseDec } from '@/lib/domain/basket-protocol/accounting/decimal';
import { computePositionPnl, type PnlEvent } from '@/lib/domain/basket-protocol/accounting/position-pnl';

// -----------------------------------------------------------------------------
// BAG Points (docs/POINTS.md), computed from verified records alone and never
// stored: the same history always gives the same points, so there is no balance
// to double-credit or to drift. Pure.
//
//   Holding  cost basis × time held. Volume earns nothing, so trading back and
//            forth earns no more than holding, and splitting money over wallets
//            earns the same. Tokens that left the wallet stop earning
//            (EXTERNAL_OUTFLOW), as does any basis the books do not know.
//   Creator  per USD actually paid on-chain, capped per (investor, Bag) at what
//            that investor's holding earned there. A creator trading their own
//            Bag from a second wallet can at most double real money's points.
//
// Amounts are bigints at the accounting scale (decimal.ts).
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
const DAY_MS = BigInt(24 * 60 * 60 * 1000);

export type TimedEvent = PnlEvent & { createdAt: string };

/** Scaled points one position earned by being held until `now`. `events` oldest first. */
export function holdingPoints(events: readonly TimedEvent[], now: number): bigint {
  let dollarMs = ZERO;
  for (let i = 0; i < events.length; i++) {
    const from = Date.parse(events[i].createdAt);
    const to = i + 1 < events.length ? Date.parse(events[i + 1].createdAt) : now;
    if (!(to > from)) continue;
    const basis = computePositionPnl(events.slice(0, i + 1)).costBasisQuote;
    if (basis !== null) dollarMs += parseDec(basis) * BigInt(to - from);
  }
  return (dollarMs * BigInt(HOLDING_POINTS_PER_USD_DAY)) / DAY_MS;
}

export interface CreatorEarning {
  bagId: string;
  /** Whose sale paid it. */
  investorId: string;
  /** USD that reached the creator, decimal string. */
  amountQuote: string;
}

export const pairKey = (e: Pick<CreatorEarning, 'bagId' | 'investorId'>) => `${e.investorId}:${e.bagId}`;

/** Scaled points for what a creator was paid. `investorHolding` has each pair's holdingPoints; a missing pair earns none. */
export function creatorPoints(earnings: readonly CreatorEarning[], creatorId: string, investorHolding: ReadonlyMap<string, bigint>): bigint {
  const byPair = new Map<string, bigint>();
  for (const e of earnings) {
    if (e.investorId === creatorId) continue;
    byPair.set(pairKey(e), (byPair.get(pairKey(e)) ?? ZERO) + parseDec(e.amountQuote) * BigInt(CREATOR_POINTS_PER_USD));
  }
  let total = ZERO;
  for (const [key, earned] of byPair) {
    const cap = investorHolding.get(key) ?? ZERO;
    total += earned < cap ? earned : cap;
  }
  return total;
}
