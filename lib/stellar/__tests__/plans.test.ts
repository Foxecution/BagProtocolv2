import { describe, expect, it } from 'vitest';
import { BagError, type Plan, type RebalanceTerms } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH } from '@/lib/config/stellar';
import { explainStellarError } from '../client';
import { DAY, driftOf, every, isRunning, partOfBag, planFacts, planState, withReason } from '../plans';

const T = 1_800_000_000;
const dca = (over: object = {}, terms: object = {}): Plan =>
  ({
    id: 1, owner: 'G', createdAt: T, runs: 0, lastRunAt: 0, used: [0n], cancelled: false, kind: 'dca',
    terms: { bagId: 0, tokenIn: STELLAR_CASH.address, amount: 500_000_000n, runs: 12, period: 7 * DAY, expiresAt: T + 84 * DAY, keeper: 'K', reference: [1n], maxAboveBps: 2000, dropBps: 0, ...terms },
    ...over,
  }) as Plan;
const rebalance = { ...dca(), kind: 'rebalance', terms: { bagId: 0, cooldown: 7 * DAY, expiresAt: T + 90 * DAY, minDriftBps: 500, maxCostBps: 200, maxRuns: 12, maxPerRun: 2_500_000_000n } as RebalanceTerms } as Plan;
const at = (driftBps: number) => ({ held: [], values: [], gaps: [], total: 0n, misplaced: 0n, driftBps });

describe('planState', () => {
  it('says when the bot is late instead of promising a purchase', () => {
    expect(planState(dca(), T + 60)).toMatch(/next check/);
    expect(planState(dca(), T + 2 * 3600)).toMatch(/^Late/);
    expect(planState(dca({}, { dropBps: 500 }), T + 2 * 3600)).toBe('Waiting for the price');
  });

  it('knows a plan that waits, and one that is over', () => {
    const waiting = dca({ runs: 1, lastRunAt: T + 10 });
    expect(planState(waiting, T + DAY)).toMatch(/^Next purchase possible from/);
    expect(isRunning(waiting, T + DAY)).toBe(true);
    for (const over of [dca({ cancelled: true }), dca({ runs: 12 }), dca({}, { expiresAt: T })]) expect(isRunning(over, T + 60)).toBe(false);
    expect(planState(dca({ cancelled: true }), T)).toBe('Stopped by you');
  });

  it('shows the drift of a rebalanced position, and does not guess when it is unread', () => {
    expect(planState(rebalance, T + 60, at(120))).toBe('On target: at most 1.2% off');
    expect(planState(rebalance, T + 60, at(1660))).toMatch(/^Off target by 16.6%/);
    expect(planState(rebalance, T + 60, null)).toBe('Watching the weights');
  });

  it('lists the signed limits', () => {
    expect(planFacts(dca())).toEqual(['50 tUSD per purchase, 0 of 12 done', 'Every week, unless an asset costs over 20% more than on the day you signed', expect.stringMatching(/^Ends /)]);
    expect(planFacts(rebalance)[1]).toBe('0 of at most 12 done, moves at most 250 tUSD each time');
    expect([DAY, 7 * DAY, 14 * DAY, 3600].map(every)).toEqual(['day', 'week', '14 days', 'hour']);
  });
});

describe('partOfBag', () => {
  it('does not take the spending money for part of the bag', () => {
    // 1,000 dollars in the wallet, 50 dollars of assets, and the bag is half dollars: 50 count.
    expect(partOfBag([5000, 2500, 2500], [1000n, 7n, 9n], [1000n, 25n, 25n], 0)).toEqual([50n, 7n, 9n]);
    expect(partOfBag([5000, 2500, 2500], [10n, 7n, 9n], [10n, 25n, 25n], 0)).toEqual([10n, 7n, 9n]);
    expect(partOfBag([5000, 5000], [7n, 9n], [1n, 1n], -1)).toEqual([7n, 9n]);
  });

  it('measures the drift', () => {
    expect(driftOf([5000, 5000], [60n, 40n])).toBe(1000);
    expect(driftOf([5000, 5000], [0n, 0n])).toBeNull();
  });
});

describe('withReason', () => {
  it('explains a refusal of the plan contract, and leaves other errors alone', async () => {
    const refused = new BagError('SIMULATION_FAILED', 'x', undefined, { contract: STELLAR.autopilot.address, code: 14 });
    await expect(withReason(Promise.reject(refused))).rejects.toThrow(/cost more than your limit/);
    const other = new BagError('SIMULATION_FAILED', 'x', undefined, { contract: 'C', code: 14 });
    await expect(withReason(Promise.reject(other))).rejects.toBe(other);
  });
});

describe('explainStellarError', () => {
  it('has words for a busy network and for a transaction that was not carried out', () => {
    expect(explainStellarError({ code: -32004, message: 'preflight queue full; retry later' })).toMatch(/busy/);
    expect(explainStellarError({ code: 1, message: 'odd' })).toBe('odd');
    expect(explainStellarError(new BagError('TRANSACTION_FAILED', 'x', 'hash'))).toMatch(/nothing moved/);
  });
});
