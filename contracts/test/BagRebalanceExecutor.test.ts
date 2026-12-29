import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { artifacts } from 'hardhat';
import { encodeFunctionData, parseEventLogs, toFunctionSelector, toEventSelector, type Hex } from 'viem';
import { E18, rng, setup, USDG } from './helpers/dca-fixture';
import {
  planRebalance,
  REBALANCE_AUTHORIZATION_TYPES,
  REBALANCE_DOMAIN,
  REBALANCE_EXECUTOR_ABI,
  rebalanceAuthorizationId,
  rebalanceAuthorizationTypedData,
  rebalancePosition,
  rebalancePrice,
  rebalanceRevocationTypedData,
  rebalanceWorth,
  type RebalanceAuthorization,
  type RebalancePosition,
} from '../../packages/bag-sdk/src/rebalance';

// BagRebalanceExecutor on the local Hardhat EVM: real BagFactory/Bag/StrategyRegistry, mock swap adapter and feeds.
// The market: NVDA 200 USD, TSLA 400 USD, target 50/50.

const E8 = 10n ** 8n;
const HOUR = 3600n;
type Trade = { assetIndex: bigint; amount: bigint; minOut: bigint; route: Hex };

async function fixture(o: { nvda?: bigint; tsla?: bigint; costBps?: bigint; limits?: Partial<RebalanceAuthorization['limits']> } = {}) {
  const c = await setup();
  const adapter = await c.viem.deployContract('RebalanceMockAdapter', [c.router.address]);
  const executor = await c.viem.deployContract('BagRebalanceExecutor', [c.bagFactory.address, c.registry.address, adapter.address, 'robinhood']);
  await adapter.write.setPrice([c.usdg.address, E18]);
  await adapter.write.setPrice([c.nvda.address, 200n * E18]);
  await adapter.write.setPrice([c.tsla.address, 400n * E18]);
  await adapter.write.setCost([o.costBps ?? 10n]);
  for (const t of [c.usdg, c.nvda, c.tsla]) await t.write.mint([adapter.address, 10n ** 27n]);
  const start = c.auth.schedule.startsAt;
  const feeds = [
    await c.viem.deployContract('DcaMockPriceFeed', [8, 200n * E8, start]),
    await c.viem.deployContract('DcaMockPriceFeed', [8, 400n * E8, start]),
  ];
  const owner = c.owner.account.address as Hex;
  // 700 USD NVDA and 300 USD TSLA: 20 points of drift.
  await c.nvda.write.mint([owner, o.nvda ?? (35n * E18) / 10n]);
  await c.tsla.write.mint([owner, o.tsla ?? (75n * E18) / 100n]);
  for (const t of [c.nvda, c.tsla]) await t.write.approve([executor.address, 2n ** 255n], { account: c.owner.account });
  const auth: RebalanceAuthorization = {
    owner,
    hubToken: c.usdg.address,
    allowedCaller: c.keeper.account.address,
    bag: c.auth.bag,
    assets: c.auth.assets.map((a, i) => ({ asset: a.asset, symbol: a.symbol, weightBps: a.weightBps, decimals: a.decimals, priceFeed: feeds[i].address, reserveRaw: 0n })),
    limits: { maxPerRunUsd: 500n * E18, maxTotalUsd: 1000n * E18, maxRuns: 5, startsAt: start, expiresAt: start + 30n * 86400n, cooldownSeconds: HOUR, minDriftBps: 500, maxCostBps: 100, maxAgeSeconds: 86400, ...o.limits },
    route: { adapter: adapter.address, swapRouter: c.router.address },
    nonce: 1n,
  };
  const deployment = { chainId: c.chainId, executor: executor.address as Hex };
  const idOf = (a: RebalanceAuthorization) => rebalanceAuthorizationId(a, deployment);
  const sign = (a: RebalanceAuthorization, wallet = c.owner) => wallet.signTypedData({ account: wallet.account, ...rebalanceAuthorizationTypedData(a, deployment) });
  const balances = async () => [await c.bal(c.nvda, owner), await c.bal(c.tsla, owner)];
  const position = async (a = auth) => rebalancePosition(a.assets, await balances(), await prices());
  const prices = () => Promise.all(feeds.map(async (f) => rebalancePrice((await f.read.answer()) as bigint, 8)));
  /** The SDK's plan for the position now, as contract trades. */
  const planned = async (a = auth, maxSold?: bigint) => {
    const p = planRebalance(a.assets, await position(a), await prices(), maxSold ?? a.limits.maxPerRunUsd)!;
    const trade = (t: { assetIndex: number; amount: bigint }): Trade => ({ assetIndex: BigInt(t.assetIndex), amount: t.amount, minOut: 1n, route: '0x' });
    return { sells: p.sells.map(trade), buys: p.buys.map(trade) };
  };
  let now = start;
  const run = async (o2: { a?: RebalanceAuthorization; sig?: Hex; sells?: Trade[]; buys?: Trade[]; t?: bigint; deadline?: bigint; from?: any; id?: Hex } = {}) => {
    const a = o2.a ?? auth;
    const trades = o2.sells && o2.buys ? { sells: o2.sells, buys: o2.buys } : { ...(await planned(a)), ...(o2.sells && { sells: o2.sells }), ...(o2.buys && { buys: o2.buys }) };
    now = o2.t ?? now + 10n;
    const sig = o2.sig ?? (await sign(a));
    await c.testClient.setNextBlockTimestamp({ timestamp: now });
    const hash = await executor.write.execute([a, { authorizationId: o2.id ?? idOf(a), deadline: o2.deadline ?? now + 600n, ...trades }, sig], { account: (o2.from ?? c.keeper).account });
    const receipt = await c.publicClient.waitForTransactionReceipt({ hash });
    return parseEventLogs({ abi: REBALANCE_EXECUTOR_ABI, logs: receipt.logs });
  };
  const state = async (a = auth) => (await executor.read.getState([a.owner, idOf(a)])) as { runs: number; soldUsd: bigint; revoked: boolean };
  /** The run must revert with `re` and leave balances and counters as they were. */
  const refused = async (re: RegExp, o2: Parameters<typeof run>[0] = {}) => {
    const snap = async () => [await balances(), await state(o2.a ?? auth), await c.bal(c.usdg, executor.address)];
    const before = await snap();
    await assert.rejects(run(o2), re);
    assert.deepEqual(await snap(), before);
  };
  return { ...c, c, adapter, executor, feeds, ownerAddress: owner, auth, deployment, idOf, sign, balances, position, prices, planned, run, state, refused, start };
}
const edit = (a: RebalanceAuthorization, f: (x: RebalanceAuthorization) => void) => {
  const x = structuredClone(a);
  f(x);
  return x;
};

describe('BagRebalanceExecutor — a run', () => {
  it('moves a drifted position back to its weights, straight in the owner wallet, and reports what it cost', async () => {
    const f = await fixture();
    const logs = await f.run();
    const after = await f.position();
    assert.ok(after.maxDriftBps <= 5n, `drift ${after.maxDriftBps}`);
    assert.equal(await f.bal(f.usdg, f.executor.address), 0n);
    for (const t of [f.nvda, f.tsla]) assert.equal(await f.bal(t, f.executor.address), 0n);
    const done = logs.find((l) => l.eventName === 'Rebalanced')!.args as any;
    assert.equal(done.driftBeforeBps, 2000n);
    assert.equal(done.soldUsd, 200n * E18);
    // two swaps at 0.10 %: about 0.40 USD on 200
    assert.ok(done.costUsd > 39n * 10n ** 16n && done.costUsd < 41n * 10n ** 16n, `${done.costUsd}`);
    assert.equal(logs.filter((l) => l.eventName === 'AssetSold').length, 1);
    assert.equal(logs.filter((l) => l.eventName === 'AssetBought').length, 1);
    assert.deepEqual([(await f.state()).runs, (await f.state()).soldUsd], [1, 200n * E18]);
  });

  it('the SDK values, plans and judges a run exactly as the contract does', async () => {
    const f = await fixture();
    const before = await f.position();
    await f.testClient.setNextBlockTimestamp({ timestamp: f.start + 1n });
    await f.testClient.mine({ blocks: 1 });
    const [nav, gaps, drift] = (await f.executor.read.positionOf([f.auth])) as [bigint, bigint[], bigint];
    assert.deepEqual([nav, [...gaps], drift], [before.nav, before.gap, before.maxDriftBps]);
    const done = (await f.run()).find((l) => l.eventName === 'Rebalanced')!.args as any;
    const worth = rebalanceWorth(before, await f.position());
    assert.deepEqual([worth.costUsd, worth.correctedUsd], [done.costUsd, done.correctedUsd]);
    assert.equal(await f.executor.read.authorizationIdOf([f.auth]), f.idOf(f.auth));
  });

  it('the owner can run it without the keeper; nobody else can', async () => {
    const f = await fixture();
    await f.refused(/CallerNotAllowed/, { from: f.other });
    await f.run({ from: f.owner });
    assert.equal((await f.state()).runs, 1);
  });
});

describe('BagRebalanceExecutor — only when it is worth it', () => {
  it('refuses a run whose cost is above the signed share of what it corrects', async () => {
    const f = await fixture({ costBps: 60n }); // two swaps: ~1.2 % of the corrected value, limit 1 %
    await f.refused(/NotWorthIt/);
    await f.adapter.write.setCost([40n]);
    await f.run();
  });

  it('refuses a position that has not drifted enough', async () => {
    const f = await fixture({ nvda: (27n * E18) / 10n, tsla: (115n * E18) / 100n }); // 54 / 46
    await f.refused(/DriftTooSmall\(400, 500\)/);
  });

  it('a pool far from the feed cannot take more than the signed cost', async () => {
    const f = await fixture();
    await f.adapter.write.setPrice([f.tsla.address, 440n * E18]); // TSLA sold 10 % too dear
    await f.refused(/NotWorthIt/);
  });
});

describe('BagRebalanceExecutor — amount and period', () => {
  it('keeps to the amount per run and in total', async () => {
    const f = await fixture({ limits: { maxPerRunUsd: 80n * E18, maxTotalUsd: 100n * E18 } });
    await f.refused(/AmountLimit/, { ...(await f.planned(f.auth, 81n * E18)) });
    await f.run();
    assert.equal((await f.state()).soldUsd, 80n * E18);
    await f.refused(/AmountLimit/, { t: f.start + 2n * HOUR });
    await f.run({ ...(await f.planned(f.auth, 20n * E18)), t: f.start + 2n * HOUR + 10n });
    assert.equal((await f.state()).soldUsd, 100n * E18);
  });

  it('runs only inside the period, once per cooldown, up to the run count', async () => {
    const f = await fixture({ limits: { maxPerRunUsd: 50n * E18, maxRuns: 2, expiresAt: 0n } as any });
    const a = edit(f.auth, (x) => (x.limits.expiresAt = f.start + 5n * HOUR));
    await f.refused(/NotDue/, { a, t: f.start - 100n });
    await f.refused(/RunDeadlinePassed/, { a, t: f.start + 5n, deadline: f.start + 4n });
    await f.run({ a, t: f.start + 10n });
    await f.refused(/NotDue/, { a, t: f.start + HOUR + 9n });
    await f.run({ a, t: f.start + HOUR + 10n });
    await f.refused(/Exhausted/, { a, t: f.start + 3n * HOUR });
    const b = edit(a, (x) => (x.nonce = 2n));
    await f.refused(/Expired/, { a: b, t: f.start + 5n * HOUR });
  });

  it('never counts or sells the reserve', async () => {
    const f = await fixture({ limits: { maxPerRunUsd: 600n * E18 } });
    const a = edit(f.auth, (x) => (x.assets[0].reserveRaw = E18)); // 200 of the 700 USD of NVDA is not the position's
    assert.equal((await f.position(a)).nav, 800n * E18);
    const { sells, buys } = await f.planned(a);
    await f.refused(/BadTrade\(4\)/, { a, sells: [{ ...sells[0], amount: (251n * E18) / 100n }], buys });
    await f.run({ a, sells, buys });
    assert.ok((await f.position(a)).maxDriftBps <= 5n);
  });
});

describe('BagRebalanceExecutor — direction', () => {
  it('refuses selling underweight, buying overweight, and overshooting', async () => {
    const f = await fixture();
    const { sells, buys } = await f.planned();
    const t = (i: bigint, amount: bigint): Trade => ({ assetIndex: i, amount, minOut: 1n, route: '0x' });
    await f.refused(/WrongDirection/, { sells: [t(1n, E18 / 10n)], buys: [t(0n, 10_000n)] });
    await f.refused(/WrongDirection/, { sells: [{ ...sells[0], amount: (sells[0].amount * 11n) / 10n }], buys });
    await f.refused(/BadTrade\(3\)/, { sells, buys: [t(0n, 10_000n)] });
    await f.refused(/BadTrade\(3\)/, { sells: [t(0n, 1n), t(0n, 1n)], buys });
    await f.refused(/BadTrade\(2\)/, { sells: [t(2n, 1n)], buys });
    await f.refused(/BadTrade\(1\)/, { sells: [], buys });
    await f.refused(/BadTrade\(1\)/, { sells, buys: [] });
    await f.refused(/BadTrade\(5\)/, { sells, buys: [t(1n, 9_999n)] });
    await f.refused(/BadTrade\(4\)/, { sells: [t(0n, 0n)], buys });
  });
});

describe('BagRebalanceExecutor — authorization', () => {
  it('a changed field, a foreign signature or a foreign id is refused', async () => {
    const f = await fixture();
    const sig = await f.sign(f.auth);
    await f.refused(/InvalidOwnerSignature/, { sig, a: edit(f.auth, (x) => (x.limits.maxCostBps = 1000)) });
    await f.refused(/InvalidOwnerSignature/, { sig: await f.sign(f.auth, f.other) });
    await f.refused(/AuthorizationMismatch/, { id: `0x${'11'.repeat(32)}` });
  });

  it('revoking stops it, by transaction or by signature, and only the owner can', async () => {
    const f = await fixture();
    await f.executor.write.revoke([f.idOf(f.auth)], { account: f.other.account });
    await f.run();
    await f.executor.write.revoke([f.idOf(f.auth)], { account: f.owner.account });
    await f.refused(/RevokedAuthorization/, { t: f.start + 2n * HOUR, ...(await fixtureTrades()) });
    const b = edit(f.auth, (x) => (x.nonce = 2n));
    const td = rebalanceRevocationTypedData(f.ownerAddress, f.idOf(b), f.deployment);
    const wrong = await f.other.signTypedData({ account: f.other.account, ...td });
    await assert.rejects(f.executor.write.revokeBySig([f.ownerAddress, f.idOf(b), wrong]), /InvalidOwnerSignature/);
    await f.executor.write.revokeBySig([f.ownerAddress, f.idOf(b), await f.owner.signTypedData({ account: f.owner.account, ...td })]);
    assert.equal((await f.state(b)).revoked, true);
    async function fixtureTrades() {
      return { sells: [{ assetIndex: 0n, amount: 1n, minOut: 1n, route: '0x' as Hex }], buys: [{ assetIndex: 1n, amount: 10_000n, minOut: 1n, route: '0x' as Hex }] };
    }
  });

  it('refuses invalid terms even when signed', async () => {
    const f = await fixture();
    const trades = await f.planned();
    const cases: [number, (x: RebalanceAuthorization) => void][] = [
      [2, (x) => (x.hubToken = x.route.adapter)],
      [3, (x) => (x.allowedCaller = `0x${'0'.repeat(40)}`)],
      [4, (x) => (x.limits.maxRuns = 0)],
      [4, (x) => (x.limits.cooldownSeconds = 0n)],
      [5, (x) => (x.limits.maxTotalUsd = x.limits.maxPerRunUsd - 1n)],
      [6, (x) => (x.assets = x.assets.slice(0, 1))],
      [7, (x) => (x.assets[0].asset = x.hubToken)],
      [8, (x) => (x.assets[0].weightBps = 4999)],
      [9, (x) => (x.assets[0].priceFeed = `0x${'0'.repeat(40)}`)],
      [10, (x) => (x.assets[1].asset = x.assets[0].asset)],
      [11, (x) => (x.route.swapRouter = x.owner)],
      [12, (x) => (x.limits.maxCostBps = 1001)],
      [12, (x) => (x.limits.minDriftBps = 0)],
      [12, (x) => (x.limits.maxAgeSeconds = 0)],
      [14, (x) => (x.assets[0].symbol = 'A|B')],
      [15, (x) => (x.assets[0].decimals = 37)],
    ];
    // Sent by the owner, who may always call: a zero keeper is refused by the terms, not by the caller check.
    for (const [code, change] of cases) await f.refused(new RegExp(`InvalidTerms\\(${code}\\)`), { a: edit(f.auth, change), ...trades, from: f.owner });
  });

  it('the asset list must be the registered BAG, and a new BAG version stops it', async () => {
    const f = await fixture();
    const trades = await f.planned();
    await f.refused(/CompositionMismatch/, { a: edit(f.auth, (x) => { x.assets[0].weightBps = 4000; x.assets[1].weightBps = 6000; }), ...trades });
    await f.refused(/BagChanged/, { a: edit(f.auth, (x) => (x.bag.bagVersion = 2n)), ...trades });
    await f.refused(/UnknownBag/, { a: edit(f.auth, (x) => (x.bag.bagId = `0x${'22'.repeat(32)}`)), ...trades });
  });
});

describe('BagRebalanceExecutor — feeds, tokens and adapters that misbehave', () => {
  it('a stale or invalid feed stops the run', async () => {
    const f = await fixture();
    const trades = await f.planned();
    await f.refused(/StalePriceFeed/, { ...trades, t: f.start + 86_401n });
    await f.feeds[1].write.set([0n, f.start + 86_400n]);
    await f.feeds[0].write.set([200n * E8, f.start + 86_400n]);
    await f.refused(/BadPriceFeed/, { ...trades, t: f.start + 86_500n });
  });

  it('changed decimals, an empty position and unspent or missing output are refused', async () => {
    const f = await fixture();
    const trades = await f.planned();
    const mode = (m: bigint) => f.adapter.write.setMode([m, f.executor.address, '0x']);
    await mode(1n);
    await f.refused(/AdapterAllowanceLeft/);
    await mode(2n);
    await f.refused(/OutputBelowMinimum/);
    await mode(3n);
    await f.refused(/OutputBelowMinimum/);
    await mode(5n);
    await f.refused(/HubLeftover/);
    await mode(0n);
    await f.nvda.write.setDecimals([8]);
    await f.refused(/AssetDecimalsMismatch/, trades);
    await f.nvda.write.setDecimals([18]);
    await f.refused(/NoPosition/, { a: edit(f.auth, (x) => x.assets.forEach((a) => (a.reserveRaw = 10n ** 30n))), ...trades });
    await f.run(trades);
  });

  it('cannot be re-entered', async () => {
    const f = await fixture();
    const trades = await f.planned();
    const data = encodeFunctionData({ abi: REBALANCE_EXECUTOR_ABI, functionName: 'execute', args: [f.auth, { authorizationId: f.idOf(f.auth), deadline: 2n ** 63n, ...trades }, await f.sign(f.auth)] });
    await f.adapter.write.setMode([4n, f.executor.address, data]);
    await f.refused(/ReentrancyGuardReentrantCall/, trades);
  });

  it('a hub balance somebody left in the executor is not used', async () => {
    const f = await fixture();
    await f.usdg.write.mint([f.executor.address, USDG(7)]);
    await f.run();
    assert.equal(await f.bal(f.usdg, f.executor.address), USDG(7));
  });
});

describe('BagRebalanceExecutor — SDK parity and planning', () => {
  it('the SDK ABI is the contract’s', async () => {
    const built = (await artifacts.readArtifact('BagRebalanceExecutor')).abi as readonly any[];
    const sel = (e: any) => `${e.type}:${e.name}:${e.type === 'event' ? toEventSelector(e) : toFunctionSelector({ ...e, type: 'function' })}`;
    const have = new Set(built.filter((e) => e.name).map(sel));
    for (const e of REBALANCE_EXECUTOR_ABI) assert.ok(have.has(sel(e)), `${(e as any).name} is not in the build`);
    const mine = new Set(REBALANCE_EXECUTOR_ABI.map(sel));
    for (const e of built.filter((x) => x.type === 'error' || x.type === 'event')) {
      if (!/^(EIP712DomainChanged|InvalidShortString|StringTooLong|StringsInsufficientHexLength|MathOverflowedMulDiv|PanicError)$/.test(e.name)) assert.ok(mine.has(sel(e)), `${e.name} is missing from the SDK`);
    }
    assert.equal(REBALANCE_DOMAIN.name, 'BagRebalanceExecutor');
    assert.ok(REBALANCE_AUTHORIZATION_TYPES.ManagedAsset.length);
  });

  it('property: a plan never overshoots, never exceeds its limit, and always corrects', () => {
    const r = rng(7);
    let planned = 0;
    for (let k = 0; k < 2000; k++) {
      const n = r.int(2, 10);
      const cuts = Array.from({ length: n }, () => r.int(1, 100));
      const total = cuts.reduce((a, b) => a + b, 0);
      const weights = cuts.map((c) => Math.max(1, Math.floor((c * 10_000) / total)));
      weights[0] += 10_000 - weights.reduce((a, b) => a + b, 0);
      const assets = weights.map((weightBps) => ({ weightBps, decimals: r.int(0, 18), reserveRaw: 0n }));
      const prices = assets.map(() => rebalancePrice(BigInt(r.int(1, 1_000_000)) * 10n ** 4n, 8));
      const balances = assets.map((a, i) => (BigInt(r.int(0, 1_000_000)) * 10n ** 34n * 10n ** BigInt(a.decimals)) / prices[i]);
      const before = rebalancePosition(assets, balances, prices);
      const limit = r.next() < 0.5 ? before.nav : before.nav / BigInt(r.int(2, 50));
      const plan = planRebalance(assets, before, prices, limit);
      if (!plan) continue;
      planned++;
      assert.equal(plan.buys.reduce((s, b) => s + b.amount, 0n), 10_000n);
      const after = [...balances];
      let sold = 0n;
      for (const s of plan.sells) {
        after[s.assetIndex] -= s.amount;
        sold += (s.amount * prices[s.assetIndex]) / 10n ** BigInt(assets[s.assetIndex].decimals + 18);
        assert.ok(before.gap[s.assetIndex] > 0n);
      }
      assert.ok(sold <= limit);
      for (const b of plan.buys) {
        assert.ok(before.gap[b.assetIndex] < 0n);
        after[b.assetIndex] += (((sold * b.amount) / 10_000n) * 10n ** BigInt(assets[b.assetIndex].decimals + 18)) / prices[b.assetIndex];
      }
      const p: RebalancePosition = rebalancePosition(assets, after, prices);
      assert.ok(p.misplaced <= before.misplaced, 'further from the targets');
    }
    assert.ok(planned > 1500);
  });
});
