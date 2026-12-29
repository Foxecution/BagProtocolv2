import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { prepareRebalance, stepRebalance, type RebalanceKeeperOptions } from '../../lib/rebalance/keeper';
import type { RouteFinder } from '../../lib/dca/keeper/chain';
import { E18 } from './helpers/dca-fixture';
import { E8, edit, fixture, HOUR } from './helpers/rebalance-fixture';

// The rebalance keeper (lib/rebalance/keeper.ts) driving the real BagRebalanceExecutor on the local Hardhat EVM.

async function withKeeper(o: Parameters<typeof fixture>[0] = {}, extra: Partial<RebalanceKeeperOptions> = {}) {
  const f = await fixture(o);
  const decimals = async (t: any) => (t.toLowerCase() === f.usdg.address.toLowerCase() ? 6n : 18n);
  // What the mock venue pays: both prices less its cost.
  const routes: RouteFinder = async (tokenIn, tokenOut, amountIn) => {
    const [pIn, pOut, cost] = await Promise.all([f.adapter.read.price([tokenIn]), f.adapter.read.price([tokenOut]), f.adapter.read.costBps()]);
    const out = (amountIn * (pIn as bigint) * 10n ** (await decimals(tokenOut))) / ((pOut as bigint) * 10n ** (await decimals(tokenIn)));
    return { routeData: '0x', amountOut: (out * (10_000n - (cost as bigint))) / 10_000n };
  };
  const options: RebalanceKeeperOptions = { publicClient: f.publicClient as any, walletClient: f.keeper as any, routes, nativeUsd: async () => 1n, ...extra };
  const sig = await f.sign(f.auth);
  const mineAt = async (t: bigint) => {
    await f.testClient.setNextBlockTimestamp({ timestamp: t });
    await f.testClient.mine({ blocks: 1 });
  };
  const step = (a = f.auth, s = sig) => stepRebalance(a, s, f.deployment, options);
  return { f, options, sig, mineAt, step };
}

describe('rebalance keeper → BagRebalanceExecutor (local EVM)', () => {
  it('waits for the start, rebalances once, then respects the cooldown and leaves an on-target position alone', async () => {
    const { f, mineAt, step } = await withKeeper();
    assert.equal((await step()).state, 'SCHEDULED');
    await mineAt(f.start + 5n);
    const sent = await step();
    assert.equal(sent.state, 'SENT', sent.detail ?? '');
    assert.ok((await f.position()).maxDriftBps <= 5n);
    const again = await step();
    assert.equal(again.state, 'COOLDOWN');
    assert.ok(again.waitSeconds > 3000 && again.waitSeconds <= 3600);
    await mineAt(f.start + HOUR + 60n);
    assert.equal((await step()).state, 'ON_TARGET');
    assert.equal((await f.state()).runs, 1);
  });

  it('sends nothing when the cost is not worth it, from the pools or from the network fee', async () => {
    const dear = await withKeeper({ costBps: 60n });
    await dear.mineAt(dear.f.start + 5n);
    const r = await dear.step();
    assert.equal(r.state, 'NOT_WORTH_IT');
    assert.match(r.detail!, /would cost \$2\.\d\d to correct \$19\d/);
    // Cheap pools, but a native coin so dear that the network fee alone is above the limit.
    const gas = await withKeeper({}, { nativeUsd: async () => 10n ** 25n });
    await gas.mineAt(gas.f.start + 5n);
    const g = await gas.step();
    assert.equal(g.state, 'NOT_WORTH_IT');
    assert.match(g.detail!, /network fee included/);
    const capped = await withKeeper({}, { maxRunCostWei: 1n });
    await capped.mineAt(capped.f.start + 5n);
    assert.match((await capped.step()).detail!, /network fee up to/);
    assert.equal((await gas.f.state()).runs + (await dear.f.state()).runs + (await capped.f.state()).runs, 0);
  });

  it('says why it cannot run: no approval, no route, a stale price, an unknown network fee, revoked', async () => {
    const k = await withKeeper();
    const { f } = k;
    await k.mineAt(f.start + 5n);
    const states = async (o: Partial<RebalanceKeeperOptions>) => (await prepareRebalance(f.auth, k.sig, f.deployment, { ...k.options, ...o }, f.keeper.account.address)).state;
    assert.equal(await states({}), 'READY');
    assert.equal(await states({ routes: async () => null }), 'NO_ROUTE');
    assert.equal(await states({ nativeUsd: async () => null }), 'PRICE_UNAVAILABLE');
    await f.nvda.write.approve([f.executor.address, E18 / 10n], { account: f.owner.account });
    assert.equal((await k.step()).state, 'ALLOWANCE');
    await f.nvda.write.approve([f.executor.address, 10n * E18], { account: f.owner.account });
    await f.feeds[0].write.set([200n * E8, f.start - 90_000n]);
    assert.equal((await k.step()).state, 'PRICE_UNAVAILABLE');
    await f.executor.write.revoke([f.idOf(f.auth)], { account: f.owner.account });
    assert.equal((await k.step()).state, 'REVOKED');
  });

  it('without a wallet it only looks; a run the contract would refuse is never sent', async () => {
    const k = await withKeeper({}, { walletClient: null });
    await k.mineAt(k.f.start + 5n);
    assert.equal((await k.step()).state, 'READY');
    const foreign = await k.f.sign(k.f.auth, k.f.other);
    const r = await k.step(k.f.auth, foreign);
    assert.equal(r.state, 'SIMULATION_REVERTED');
    assert.match(r.detail!, /InvalidOwnerSignature/);
    assert.equal((await k.f.state()).runs, 0);
  });

  it('splits a large correction over several runs inside the total', async () => {
    const k = await withKeeper();
    const a = edit(k.f.auth, (x) => { x.limits.maxPerRunUsd = 90n * E18; x.limits.maxTotalUsd = 150n * E18; x.limits.minDriftBps = 100; });
    const sig = await k.f.sign(a);
    let t = k.f.start + 5n;
    const sold: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      await k.mineAt(t);
      const r = await k.step(a, sig);
      sold.push((await k.f.state(a)).soldUsd);
      if (i < 2) assert.equal(r.state, 'SENT', r.detail ?? '');
      t += 2n * HOUR;
    }
    assert.ok(sold[0] > 89n * E18 && sold[0] <= 90n * E18);
    assert.ok(sold[1] > 149n * E18 && sold[1] <= 150n * E18);
    assert.ok(sold[2] <= 150n * E18);
  });
});
