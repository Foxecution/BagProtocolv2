import { describe, expect, it } from 'vitest';
import { BagSdkError } from '../src/errors';
import { dcaCompositionHash } from '../src/dca';
import {
  buildRebalanceAuthorization, checkRebalanceTerms, planRebalance, rebalanceAuthorizationId, rebalancePosition, rebalancePrice, rebalanceRunDue, rebalanceWorth,
} from '../src/rebalance';
import type { Hex } from '../src/types';
import feetest from './fixtures/feetest.v1.bag.json';

const B = (x: number) => BigInt(x);
const E18 = B(10) ** B(18);
const TSLA = '0x322f0929c4625ed5bad873c95208d54e1c003b2d' as Hex;
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec' as Hex;
const HUB = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Hex;
const at = (d: string) => `0x${d.repeat(40)}` as Hex;
const limits = { maxPerRunUsd: B(100) * E18, maxTotalUsd: B(500) * E18, maxRuns: 5, startsAt: B(1000), expiresAt: B(100_000), cooldownSeconds: B(3600), minDriftBps: 500, maxCostBps: 100, maxAgeSeconds: 90_000 };
const build = (over: Partial<Parameters<typeof buildRebalanceAuthorization>[0]> = {}) => {
  const bag = JSON.parse(JSON.stringify(feetest));
  const composition = dcaCompositionHash('robinhood', [{ asset: NVDA, symbol: 'NVDA', decimals: 18, weightBps: 5000 }, { asset: TSLA, symbol: 'TSLA', decimals: 18, weightBps: 5000 }]);
  return buildRebalanceAuthorization({
    bag, owner: at('1'), hubToken: HUB, allowedCaller: at('5'), registry: { bagId: `0x${'a'.repeat(64)}`, bagVersion: 1, compositionHash: composition },
    priceFeeds: { [NVDA]: at('6'), [TSLA.toUpperCase().replace('0X', '0x')]: at('7') }, limits, route: { adapter: at('4'), swapRouter: at('3') }, nonce: B(1), ...over,
  });
};

describe('rebalance terms', () => {
  it('builds valid terms whose id covers every limit and the deployment', () => {
    const auth = build();
    expect(checkRebalanceTerms(auth)).toEqual([]);
    const id = rebalanceAuthorizationId(auth, { chainId: 1, executor: at('9') });
    expect(rebalanceAuthorizationId(auth, { chainId: 2, executor: at('9') })).not.toBe(id);
    for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
      const v = auth.limits[key];
      const changed = { ...auth, limits: { ...auth.limits, [key]: typeof v === 'bigint' ? v + B(1) : v + 1 } };
      expect(rebalanceAuthorizationId(changed, { chainId: 1, executor: at('9') }), key).not.toBe(id);
    }
  });
  it('refuses a missing price feed, another composition and unbounded terms', () => {
    expect(() => build({ priceFeeds: { [NVDA]: at('6') } })).toThrow(BagSdkError);
    expect(() => build({ registry: { bagId: `0x${'a'.repeat(64)}`, bagVersion: 1, compositionHash: `0x${'b'.repeat(64)}` } })).toThrow(/registered content/);
    expect(() => build({ limits: { ...limits, maxCostBps: 1_001 } })).toThrow(/maxCostBps/);
    expect(() => build({ limits: { ...limits, maxTotalUsd: B(1) } })).toThrow(/maxTotalUsd/);
    expect(() => build({ allowedCaller: at('0') })).toThrow(BagSdkError);
  });
});

describe('rebalance arithmetic', () => {
  const assets = [{ weightBps: 5000, decimals: 18, reserveRaw: B(0) }, { weightBps: 5000, decimals: 6, reserveRaw: B(1_000_000) }];
  const prices = [rebalancePrice(B(200) * B(10) ** B(8), 8), rebalancePrice(B(100) * B(10) ** B(8), 8)];
  // $1400 of the first; $600 of the second, plus one token outside the position
  const position = rebalancePosition(assets, [B(7) * E18, B(7_000_000)], prices);

  it('values the position without what the wallet holds outside it', () => {
    expect([position.nav, position.gap[0], position.maxDriftBps]).toEqual([B(2000) * E18, B(400) * E18, B(2000)]);
  });
  it('sells down to target, or in proportion up to the limit', () => {
    expect(planRebalance(assets, position, prices, B(1000) * E18)).toEqual({ sells: [{ assetIndex: 0, amount: B(2) * E18 }], buys: [{ assetIndex: 1, amount: B(10_000) }] });
    expect(planRebalance(assets, position, prices, B(100) * E18)!.sells[0].amount).toBe(E18 / B(2));
    expect(planRebalance(assets, position, prices, B(1000) * E18, B(401) * E18)).toBeNull();
  });
  it('weighs cost, network fee included, against the value put back in place', () => {
    const after = rebalancePosition(assets, [B(5) * E18, B(10_980_000)], prices); // 2 USD lost
    const worth = rebalanceWorth(position, after, E18);
    expect(worth.costUsd).toBe(B(3) * E18);
    expect(worth.costBps! > B(74) && worth.costBps! < B(77)).toBe(true);
    expect(rebalanceWorth(position, position).costBps).toBeNull();
  });
  it('follows the signed calendar', () => {
    const st = { runs: 0, lastRunAt: B(0), revoked: false, soldUsd: B(0) };
    expect(rebalanceRunDue(limits, st, B(999)).state).toBe('SCHEDULED');
    expect(rebalanceRunDue(limits, st, B(1000)).state).toBe('DUE');
    expect(rebalanceRunDue(limits, { ...st, runs: 1, lastRunAt: B(1000) }, B(4599))).toEqual({ state: 'COOLDOWN', nextDueAt: B(4600) });
    expect(rebalanceRunDue(limits, { ...st, soldUsd: limits.maxTotalUsd }, B(2000)).state).toBe('COMPLETED');
    expect(rebalanceRunDue(limits, st, B(100_000)).state).toBe('EXPIRED');
    expect(rebalanceRunDue(limits, { ...st, revoked: true }, B(2000)).state).toBe('REVOKED');
  });
});
