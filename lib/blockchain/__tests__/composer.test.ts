import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARTITION_MAX_PARTS, planPartition, simulatePartition } from '@/packages/bag-sdk/src';
import {
  buildComposerPurchase,
  buildComposerRebalance,
  buildComposerSweep,
  ComposerIneligibleError,
  composerLegEnforcedMinOutputRaw,
  composerLegSimulatedOutputRaw,
  isComposerEligible,
  rebalanceShape,
} from '../composer';
import { out } from './composer-fixtures';

// Building the transaction itself is covered in lib/bag-composer/__tests__/compose.test.ts.

const COMPOSER = '0x00000000000000000000000000000000000C0DE0';
const USER = '0x1111111111111111111111111111111111111111';
const HUB = '0x7E955252E15c84f5768B83c41a71F9eba181802F';
const [A, B, C] = ['a1', 'b2', 'c3'].map((x) => `0x${x.padStart(40, '0')}`);
const CHAINS = ['robinhood', 'base', 'arbitrum'] as const;

beforeEach(() => {
  for (const c of CHAINS) vi.stubEnv(`BAG_COMPOSER_ADDRESS_${c.toUpperCase()}_TESTNET`, COMPOSER);
});
afterEach(() => vi.unstubAllEnvs());

describe('isComposerEligible', () => {
  it('needs a deployed BagComposer and at least one leg', () => {
    for (const c of CHAINS) expect(isComposerEligible(c, [{}])).toBe(true);
    expect(isComposerEligible('robinhood', [])).toBe(false);
    expect(isComposerEligible('solana', [{}])).toBe(false);
    vi.stubEnv('BAG_COMPOSER_ADDRESS_BASE_TESTNET', '');
    expect(isComposerEligible('base', [{}])).toBe(false);
  });

  it('refuses to build on a chain without one, and says why', async () => {
    vi.stubEnv('BAG_COMPOSER_ADDRESS_BASE_TESTNET', '');
    const request = { chain: 'base' as const, signerAddress: USER, slippageBps: 100 };
    const buy = buildComposerPurchase({ ...request, inputTokenAddress: HUB, inputAmountRaw: '1', legs: [{ address: A, weightBps: 10000, symbol: 'A' }] });
    await expect(buy).rejects.toThrow(ComposerIneligibleError);
    await expect(buy).rejects.toThrow(/not deployed/);
    await expect(buildComposerSweep({ ...request, inputs: [], outputTokenAddress: HUB })).rejects.toThrow(/no tokens were given/);
  });
});

describe('a leg\'s amounts', () => {
  const outputs = { 'swap_0.amountOut': out(500, 495), 'swap_1.amountOut': out(null), swap_2: out(7, 6) };

  it('come from its own output port, and are null (never a guess) when missing', () => {
    expect([composerLegSimulatedOutputRaw(outputs, 0), composerLegEnforcedMinOutputRaw(outputs, 0)]).toEqual(['500', '495']);
    for (const i of [1, 2, 9]) expect([composerLegSimulatedOutputRaw(outputs, i), composerLegEnforcedMinOutputRaw(outputs, i)]).toEqual([null, null]);
  });
});

describe('rebalance', () => {
  it('goes through the hub stablecoin except for a 1-to-1 swap, or when the hub itself is traded', () => {
    expect(rebalanceShape(1, 1)).toBe('ONE_SELL');
    expect(rebalanceShape(3, 1)).toBe('HUB');
    expect(rebalanceShape(1, 3)).toBe('HUB');
    expect(rebalanceShape(3, 1, true)).toBe('ONE_BUY');
    expect(rebalanceShape(1, 3, true)).toBe('ONE_SELL');
  });

  it('refuses bad trades before anything is quoted', async () => {
    const sell = (address: string, amountRaw = '10') => ({ address, amountRaw, symbol: address.slice(-2) });
    const buy = (address: string, weightBps: number) => ({ address, weightBps, symbol: address.slice(-2) });
    const run = (sells: ReturnType<typeof sell>[], buys: ReturnType<typeof buy>[]) =>
      buildComposerRebalance({ chain: 'robinhood', sells, buys, hubTokenAddress: HUB, signerAddress: USER, slippageBps: 100 });
    await expect(run([sell(A), sell(A)], [buy(B, 10000)])).rejects.toThrow(/sold twice/);
    await expect(run([sell(A, '0')], [buy(B, 10000)])).rejects.toThrow(/positive integer/);
    await expect(run([sell(A)], [buy(A, 10000)])).rejects.toThrow(/both sold and bought/);
    await expect(run([sell(A)], [buy(B, 5000), buy(B, 5000)])).rejects.toThrow(/bought twice/);
    await expect(run([sell(A)], [buy(B, 9999)])).rejects.toThrow(/exactly 10000/);
    await expect(run([sell(HUB), sell(A)], [buy(B, 5000), buy(C, 5000)])).rejects.toThrow(/hub stablecoin/);
    await expect(run([sell(A)], [])).rejects.toThrow(ComposerIneligibleError);
  });
});

// The old cascade as Composer executed it (core.split rounds output `a` up), for the issue #88 comparison.
// Each step's bps relative to the REMAINING pool, rounded (the removed computeCascadeSplitBps, kept here as history).
function cascadeSteps(weights: number[]): number[] {
  const steps: number[] = [];
  let remaining = 10000;
  for (let i = 0; i < weights.length - 1; i++) {
    steps.push(Math.min(9999, Math.max(1, Math.round((weights[i] / remaining) * 10000))));
    remaining -= weights[i];
  }
  return steps;
}
function cascadeDelivered(amount: bigint, weights: number[]): bigint[] {
  const steps = cascadeSteps(weights);
  let remaining = amount;
  const out = steps.map((bps) => {
    const a = (remaining * BigInt(bps) + BigInt(9999)) / BigInt(10000);
    remaining -= a;
    return a;
  });
  return [...out, remaining];
}
const exact = (amount: bigint, w: number) => (amount * BigInt(w)) / BigInt(10000);

describe('core.partition allocation (issue #88)', () => {
  const A = BigInt(1_000_000_000);

  it('the issue\'s cases: every leg gets exactly its weight; the cascade drifted', () => {
    for (const w of [[2500, 2500, 2500, 2500], [3333, 3333, 3334], [9001, 7, 992]]) {
      const got = simulatePartition(A, w);
      expect(got.reduce((s, x) => s + x, BigInt(0))).toBe(A);
      got.forEach((g, i) => expect(g).toBe(exact(A, w[i])));
    }
    // What the issue measured for the cascade: 2500×4 → 0, −25 000, +12 500, +12 500.
    expect(cascadeDelivered(A, [2500, 2500, 2500, 2500]).map((g) => g - exact(A, 2500))).toEqual([BigInt(0), BigInt(-25000), BigInt(12500), BigInt(12500)]);
  });

  it('up to 16 legs: one node; each leg is floor(amount × weight), the last takes under n raw units of dust', () => {
    let seed = 3;
    const rand = (m: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % m);
    for (let t = 0; t < 3000; t++) {
      const n = 2 + rand(15);
      const raw = Array.from({ length: n }, () => 1 + rand(4000));
      const sum = raw.reduce((a, b) => a + b, 0);
      const w = raw.map((x) => Math.max(1, Math.floor((x * 10000) / sum)));
      w[0] += 10000 - w.reduce((a, b) => a + b, 0);
      if (w.some((x) => x <= 0)) continue;
      expect(planPartition(w)).toEqual({ outerBps: w, groups: w.map((_, i) => ({ legs: [i], innerBps: null })) });
      const amount = BigInt(1 + rand(1_000_000_007)) * BigInt(1 + rand(1000));
      const got = simulatePartition(amount, w);
      expect(got.reduce((s, x) => s + x, BigInt(0))).toBe(amount);
      got.forEach((g, i) => {
        const d = g - exact(amount, w[i]);
        if (i < n - 1) expect(d).toBe(BigInt(0));
        else expect(d >= BigInt(0) && d < BigInt(n)).toBe(true);
      });
    }
  });

  it('above 16 legs: at most 16 groups of 2–16, every leg within about 1 bp of its weight; one leg needs no node', () => {
    const w = Array.from({ length: 100 }, () => 100); // the largest basket validate_bag allows
    const plan = planPartition(w);
    expect(plan.outerBps.length).toBeLessThanOrEqual(PARTITION_MAX_PARTS);
    for (const g of plan.groups) expect(g.legs.length >= 2 && g.legs.length <= PARTITION_MAX_PARTS).toBe(true);
    expect(planPartition(Array.from({ length: 17 }, (_, i) => (i === 0 ? 10000 - 16 * 588 : 588))).groups.map((g) => g.legs.length)).toEqual([9, 8]);
    const odd = Array.from({ length: 37 }, (_, i) => 1 + ((i * 97) % 400));
    const oddSum = odd.reduce((a, b) => a + b, 0);
    const ow = odd.map((x) => Math.floor((x * 10000) / oddSum));
    ow[0] += 10000 - ow.reduce((a, b) => a + b, 0);
    for (const weights of [w, ow]) {
      const got = simulatePartition(A, weights);
      expect(got.reduce((s, x) => s + x, BigInt(0))).toBe(A);
      got.forEach((g, i) => expect(Math.abs(Number(g - exact(A, weights[i])))).toBeLessThanOrEqual(Number(A) / 10000 + 16));
    }
    expect(simulatePartition(A, [10000])).toEqual([A]);
    expect(() => planPartition([5000, 4000])).toThrow(/sum to 9000, not 10000/);
    expect(() => planPartition([10000, 0])).toThrow(/positive/);
  });
});
