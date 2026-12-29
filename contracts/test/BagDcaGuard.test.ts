import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { type Hex } from 'viem';
import { assertNothingMoved, ceilingMinTs, clone, DAY, setup, snapshot, USDG, v3Routes, type Auth, type Ctx } from './helpers/dca-fixture';

// The two bounds added on top of the signed ceilings: the price-feed guard, and the owner's own run when the
// keeper stops. Local Hardhat EVM with mock Uniswap and a mock Chainlink feed.

const E8 = 10n ** 8n;

/** The fixture's authorization with a feed on NVDA (market 200) and TSLA (market 400), and ceilings at twice the market. */
async function withFeeds(o: { deviationBps?: number; maxAge?: number } = {}) {
  const c = await setup();
  const a = clone(c.auth);
  const at = a.schedule.startsAt;
  const nvda = await c.viem.deployContract('DcaMockPriceFeed', [8, 200n * E8, at]);
  const tsla = await c.viem.deployContract('DcaMockPriceFeed', [8, 400n * E8, at]);
  a.assets[0].priceFeed = nvda.address;
  a.assets[1].priceFeed = tsla.address;
  a.assets[0].maxPriceRaw = USDG(400);
  a.assets[1].maxPriceRaw = USDG(800);
  a.guard = { maxDeviationBps: o.deviationBps ?? 100, maxAgeSeconds: o.maxAge ?? 3600 };
  return { c, a, sig: await c.sign(a), nvda, tsla };
}
const refused = async (c: Ctx, a: Auth, run: () => Promise<unknown>, re: RegExp) => {
  const before = await snapshot(c, a);
  await assert.rejects(run(), re);
  await assertNothingMoved(c, a, before);
};

describe('BagDcaExecutor — price feed guard', () => {
  it('bounds a run near the market even when the ceiling is far above it', async () => {
    const { c, a, sig } = await withFeeds();
    // 5 USDG at 200 USDG, less 1 %: 0.02475 NVDA. The ceiling alone would accept 0.0125.
    await c.at(a.schedule.startsAt + 1n);
    await c.testClient.mine({ blocks: 1 });
    assert.deepEqual(await c.executor.read.currentMinimums([a]), [2475n * 10n ** 13n, 12375n * 10n ** 12n]);
    // The pool is pushed 5 % above the feed: inside the ceiling, outside the band.
    await c.router.write.setRate([c.nvda.address, 10n ** 18n, USDG(210)]);
    await c.at(a.schedule.startsAt + 20n);
    await refused(c, a, () => c.execute(a, sig), /Too little received/);
    await c.router.write.setRate([c.nvda.address, 10n ** 18n, USDG(201)]);
    await c.at(a.schedule.startsAt + 40n);
    await c.execute(a, sig);
    assert.equal((await c.state(a)).runs, 1);
  });

  it('the ceiling still binds when the feed itself is far above it', async () => {
    const { c, a, sig, nvda } = await withFeeds();
    await nvda.write.set([1000n * E8, a.schedule.startsAt]);
    await c.router.write.setRate([c.nvda.address, 10n ** 18n, USDG(1000)]);
    await c.at(a.schedule.startsAt + 1n);
    await refused(c, a, () => c.execute(a, sig), /Too little received/);
  });

  it('a stale, future, zero or negative answer stops the run, and it resumes when the feed does', async () => {
    const { c, a, sig, nvda } = await withFeeds({ maxAge: 60 });
    const s = a.schedule.startsAt;
    await c.at(s + 61n);
    await refused(c, a, () => c.execute(a, sig), /StalePriceFeed/);
    for (const [answer, updatedAt, re] of [[200n * E8, s + 10_000n, /StalePriceFeed/], [0n, s + 60n, /BadPriceFeed/], [-1n, s + 60n, /BadPriceFeed/]] as const) {
      await nvda.write.set([answer, updatedAt]);
      await refused(c, a, () => c.execute(a, sig, { window: 0n, deadline: s + DAY }), re);
    }
    await nvda.write.set([200n * E8, s + 200n]);
    const tsla = await c.viem.getContractAt('DcaMockPriceFeed', a.assets[1].priceFeed);
    await tsla.write.set([400n * E8, s + 200n]);
    await c.at(s + 210n);
    await c.execute(a, sig);
  });

  it('feeds with other decimals give the same minimum; the band must be 1–2000 bps and is zero without feeds', async () => {
    const { c, a } = await withFeeds();
    const feed18 = await c.viem.deployContract('DcaMockPriceFeed', [18, 200n * 10n ** 18n, a.schedule.startsAt]);
    const b = clone(a);
    b.assets[0].priceFeed = feed18.address;
    await c.at(a.schedule.startsAt + 1n);
    await c.testClient.mine({ blocks: 1 });
    assert.deepEqual(await c.executor.read.currentMinimums([b]), await c.executor.read.currentMinimums([a]));
    let t = a.schedule.startsAt + 10n;
    for (const guard of [{ maxDeviationBps: 0, maxAgeSeconds: 60 }, { maxDeviationBps: 2001, maxAgeSeconds: 60 }, { maxDeviationBps: 100, maxAgeSeconds: 0 }]) {
      const x = { ...clone(a), guard };
      await c.at((t += 10n));
      await refused(c, x, async () => c.execute(x, await c.sign(x)), /InvalidTerms/);
    }
    const plain = clone(c.auth);
    await c.at((t += 10n));
    await c.testClient.mine({ blocks: 1 });
    assert.deepEqual(await c.executor.read.currentMinimums([plain]), plain.assets.map((x) => ceilingMinTs(USDG(5), x)));
  });
});

describe('BagDcaExecutor — the owner runs a window without the keeper', () => {
  it('under exactly the keeper’s rules: once per window, same limits, not after revocation; and the keeper then has nothing to do', async () => {
    const c = await setup();
    const a = c.auth;
    const sig = await c.sign(a);
    const asOwner = await c.viem.getContractAt('BagDcaExecutor', c.executor.address, { client: { wallet: c.owner } });
    const run = (window: bigint) => ({ authorizationId: c.idOf(a) as Hex, window, deadline: a.schedule.expiresAt, routes: v3Routes([3000, 3000]), minOutFloors: [] });
    await c.at(a.schedule.startsAt + 1n);
    await asOwner.write.execute([a, run(0n), sig]);
    assert.equal((await c.state(a)).runs, 1);
    await c.at(a.schedule.startsAt + 100n);
    await refused(c, a, () => asOwner.write.execute([a, run(0n), sig]), /NotDue/);
    await refused(c, a, () => c.execute(a, sig, { window: 0n, deadline: a.schedule.expiresAt }), /NotDue/);
    await asOwner.write.revoke([c.idOf(a)]);
    await c.at(a.schedule.startsAt + DAY + 100n);
    await refused(c, a, () => asOwner.write.execute([a, run(1n), sig]), /RevokedAuthorization/);
  });
});
