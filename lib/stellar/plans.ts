import { AutopilotClient, formatUnits, nextRunAt, waitingFor, type Plan, type Position, type Refusal } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH, stellarSymbol } from '@/lib/config/stellar';
import { bagClient, showUnits } from './client';

// Automatic buying and rebalancing on Stellar (stellar/contracts/autopilot): one signature starts a plan, the money
// stays in the wallet between runs. The plans live in the contract, so no server or sign-in is needed to read them.

export const autopilot = new AutopilotClient(bagClient, STELLAR.autopilot.address);

export const DAY = 86_400;
/** Stellar does not keep an allowance longer than this, so no plan can last longer. */
export const MAX_DAYS = 170;

const REFUSED: Record<Refusal, string> = {
  PlanNotFound: 'This plan does not exist.',
  BadTerms: 'The contract does not accept these limits.',
  BadDuration: `A plan can last at most ${MAX_DAYS} days.`,
  TooManyPlans: 'You have 16 plans running, which is the most one wallet can have. Stop one first.',
  NotAllowed: 'Only the owner of the plan or BAG’s bot can run it.',
  Cancelled: 'This plan was stopped.',
  Expired: 'This plan has ended.',
  Finished: 'This plan has finished.',
  TooEarly: 'It is too early for the next run.',
  BadTrade: 'The prices moved while this was prepared. Try again.',
  PriceNotReached: 'Not run: the price is outside the limit you signed.',
  PriceUnavailable: 'Not run: a price could not be read.',
  OnTarget: 'Not run: the bag is close enough to its weights.',
  NotWorthIt: 'Not run: it would cost more than your limit allows for the correction.',
  OverLimit: 'Not run: it would go over the limits you signed.',
};

/** Runs a call to the plan contract; when the contract refuses, the error says why. Nothing moved then. */
export async function withReason<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    const refusal = autopilot.refusal(error);
    throw refusal ? new Error(REFUSED[refusal]) : error;
  }
}

/** The plan can still run. */
export const isRunning = (plan: Plan, now: number) => {
  const reason = waitingFor(plan, now);
  return reason === null || reason === 'TooEarly';
};

export const when = (seconds: number) => new Date(seconds * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
export const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' });
export const pct = (bps: number) => `${bps / 100}%`;

/** How long the bot may be late before the screen says so. */
const LATE = 3_600;

/** What a plan is doing now, in one sentence. `position` only for rebalancing, null when it could not be read. */
export function planState(plan: Plan, now: number, position: Position | null = null): string {
  const reason = waitingFor(plan, now);
  if (reason === 'Cancelled') return 'Stopped by you';
  if (reason === 'Expired') return 'Ended';
  if (reason === 'Finished') return 'Finished';
  if (reason) return plan.kind === 'dca' ? `Next purchase possible from ${when(nextRunAt(plan))}` : `Rebalanced. Can run again from ${when(nextRunAt(plan))}`;
  if (plan.kind === 'rebalance') {
    if (!position) return 'Watching the weights';
    return position.driftBps < plan.terms.minDriftBps ? `On target: at most ${pct(position.driftBps)} off` : `Off target by ${pct(position.driftBps)}. Rebalances when it is worth the cost`;
  }
  if (plan.terms.dropBps > 0) return 'Waiting for the price';
  return now - nextRunAt(plan) > LATE ? 'Late: BAG’s bot has not bought yet. You can run it yourself' : 'Buying at the bot’s next check';
}

/** The limits the owner signed and what was used of them. */
export function planFacts(plan: Plan): string[] {
  const { terms } = plan;
  if (plan.kind === 'dca') {
    const t = plan.terms;
    const symbol = stellarSymbol(t.tokenIn);
    return [
      `${showUnits(t.amount, 2)} ${symbol} per purchase, ${plan.runs} of ${t.runs} done`,
      t.dropBps > 0 ? `Buys only when the bag is ${pct(t.dropBps)} cheaper than on the day you signed` : `Every ${every(t.period)}, unless an asset costs over ${pct(t.maxAboveBps)} more than on the day you signed`,
      `Ends ${day(terms.expiresAt)}`,
    ];
  }
  const t = plan.terms;
  return [
    `Starts at ${pct(t.minDriftBps)} off target, costs at most ${pct(t.maxCostBps)} of what it corrects`,
    `${plan.runs} of at most ${t.maxRuns} done, moves at most ${showUnits(t.maxPerRun, 2)} ${STELLAR_CASH.symbol} each time`,
    `Ends ${day(t.expiresAt)}`,
  ];
}

export function every(period: number): string {
  if (period % DAY !== 0) return period === 3_600 ? 'hour' : `${period / 3_600} hours`;
  return period === DAY ? 'day' : period === 7 * DAY ? 'week' : `${period / DAY} days`;
}

/**
 * How much of each balance to count as this bag. The chain does not record which bag a token came from. An asset is
 * counted whole, but the test dollar is also the wallet's spending money: only its weight's worth next to the other
 * assets counts. `values` are the balances in the test dollar.
 */
export function partOfBag(weightsBps: readonly number[], balances: readonly bigint[], values: readonly bigint[], cash: number): bigint[] {
  if (cash < 0) return [...balances];
  const others = values.reduce((sum, v, i) => (i === cash ? sum : sum + v), 0n);
  const weight = BigInt(weightsBps[cash]);
  const fair = weight >= 10_000n ? balances[cash] : (others * weight) / (10_000n - weight);
  return balances.map((b, i) => (i === cash && fair < b ? fair : b));
}

/** The furthest any asset is from its weight, in basis points. Null when nothing is held. */
export function driftOf(weightsBps: readonly number[], values: readonly bigint[]): number | null {
  const total = values.reduce((a, b) => a + b, 0n);
  if (total <= 0n) return null;
  return Math.max(...values.map((v, i) => Math.abs(Number((v * 10_000n) / total) - weightsBps[i])));
}

/** A raw amount as text for an input, so that reading it back gives the same amount. */
export const asInput = (units: bigint) => formatUnits(units).replace(/,/g, '');
