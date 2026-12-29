import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { computeOnChainBagId, computeOnChainCompositionHash, deriveOnChainBagId } from '@/lib/domain/basket-protocol/onchain';
import { createDraftBag, createTestDatabase, insertUser, validRecipeInput, type TestDatabase } from '@/lib/server/__tests__/integration/pg-harness';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { fromBigJson, toBigJson } from '../json';
import type { AutomationChain } from '../chain';
import { runAutomationPass } from '../runner';
import { planView, preparePlan, runPlanNow, stopPlan, submitPlan, type Deps } from '../service';
import { AutomationStore, PlanConflictError } from '../store';

// -----------------------------------------------------------------------------
// Automatic buying and rebalancing END TO END: a real PostgreSQL, the real
// executors, BagFactory and StrategyRegistry on Hardhat's in-process EVM (mock
// market), and the app's own service and scheduled pass. The owner signs, the
// bot sends, and the position in BAG's books follows. NOT a real network.
// -----------------------------------------------------------------------------

const DAY = 86_400;
const HOUR = 3600;
const big = BigInt;

let db: TestDatabase;
// Hardhat's own test fixture (ES2020 sources outside the app's TypeScript project, so loaded untyped).
let c: any;
const E18 = BigInt(10) ** BigInt(18);
const USDG = (x: number) => BigInt(x) * BigInt(1_000_000);
let store: AutomationStore;
let rebalancer: Awaited<ReturnType<typeof deployRebalancer>>;
let bagId: string;
let userId: string;
let chain: AutomationChain;
let deps: Deps;

const owner = () => c.owner.account.address.toLowerCase() as Hex;
const session = () => ({ userId, walletAddress: owner() });
const time = async () => Number((await c.publicClient.getBlock()).timestamp);
const mine = (blocks: number) => c.testClient.mine({ blocks });
const pass = (over: Partial<Parameters<typeof runAutomationPass>[0]> = {}) => runAutomationPass({ admin: db.client, store, chain, deadlineMs: Date.now() + 60_000, ...over });
const holdings = async () => {
  const { rows } = await db.admin.query('select address, quantity_raw from bag_investor_holdings where user_id = $1 and bag_id = $2', [userId, bagId]);
  const of = (t: { address: string }) => big(rows.find((r) => r.address === t.address.toLowerCase())?.quantity_raw ?? 0);
  return { nvda: of(c.nvda), tsla: of(c.tsla) };
};
const wallet = async (): Promise<{ nvda: bigint; tsla: bigint; usdg: bigint }> => ({ nvda: await c.bal(c.nvda, owner()), tsla: await c.bal(c.tsla, owner()), usdg: await c.bal(c.usdg, owner()) });
const feedUsd = [200, 400];
async function setFeed(token: { address: string }, usd: number) {
  const feed = await c.viem.getContractAt('DcaMockPriceFeed', chain.config.feeds[token.address.toLowerCase()]);
  await feed.write.set([big(usd) * big(10) ** big(8), big(await time())]);
}
/** The scheduled function comes back later: time passes, and what waited is due again. */
async function later(seconds: number) {
  await c.testClient.increaseTime({ seconds });
  await mine(1);
  for (const [i, t] of [c.nvda, c.tsla].entries()) await setFeed(t, feedUsd[i]); // a live feed keeps answering
  await db.admin.query('update dca_keeper.jobs set next_check_at = now()');
  await db.admin.query('update bag_automation.plans set next_check_at = now()');
}
/** What the browser does: approve, sign, and send back what it was given. */
async function sign(prepared: Awaited<ReturnType<typeof preparePlan>>, approve = true) {
  const received = fromBigJson<typeof prepared>(toBigJson(prepared));
  if (approve) for (const a of received.approvals) await (await c.viem.getContractAt('DcaToken', a.token, { client: { wallet: c.owner } })).write.approve([a.spender, a.amountRaw]);
  return { authorization: received.authorization, signature: await c.owner.signTypedData({ account: c.owner.account, ...(received.typedData as any) }) };
}

async function deployRebalancer() {
  const adapter = await c.viem.deployContract('RebalanceMockAdapter', [c.router.address]);
  const executor = await c.viem.deployContract('BagRebalanceExecutor', [c.bagFactory.address, c.registry.address, adapter.address, 'robinhood']);
  await adapter.write.setPrice([c.usdg.address, E18]);
  await adapter.write.setPrice([c.nvda.address, big(200) * E18]);
  await adapter.write.setPrice([c.tsla.address, big(400) * E18]);
  await adapter.write.setCost([big(10)]);
  for (const t of [c.usdg, c.nvda, c.tsla]) await t.write.mint([adapter.address, big(10) ** big(27)]);
  return { adapter, executor };
}

beforeAll(async () => {
  db = await createTestDatabase({ mode: 'fresh' });
  c = await (await import(/* @vite-ignore */ path.resolve('contracts/test/helpers/dca-fixture.ts'))).setup();
  rebalancer = await deployRebalancer();
  const t = big(await time());
  const feed = async (usd: number) => (await c.viem.deployContract('DcaMockPriceFeed', [8, big(usd) * big(10) ** big(8), t])).address as Hex;
  const feeds = { [c.nvda.address.toLowerCase()]: await feed(200), [c.tsla.address.toLowerCase()]: await feed(400) };

  // The Bag: in BAG's database and, by its creator, on chain.
  const creator = c.creator.account.address.toLowerCase();
  const creatorId = await insertUser(db, creator);
  userId = await insertUser(db, owner());
  const assets = [
    { chain: 'robinhood' as const, address: c.nvda.address.toLowerCase(), symbol: 'NVDA', decimals: 18, weightBps: 5000 },
    { chain: 'robinhood' as const, address: c.tsla.address.toLowerCase(), symbol: 'TSLA', decimals: 18, weightBps: 5000 },
  ];
  const { bag } = await createDraftBag(db, creatorId, validRecipeInput({ assets, minInvestment: 0 }));
  bagId = bag.id;
  const ref = computeOnChainBagId(bagId);
  const factory = await c.viem.getContractAt('BagFactory', c.bagFactory.address, { client: { wallet: c.creator } });
  const tx = await factory.write.createBag([ref, computeOnChainCompositionHash(assets), bagId, true]);
  const q = await db.admin.connect(); // one transaction: a deployed Bag is never still a draft
  await q.query('begin');
  await q.query(
    `insert into bag_deployments (bag_id, chain, status, factory_address, contract_address, tx_hash, block_number, on_chain_bag_id, on_chain_creator) values ($1, 'robinhood', 'DEPLOYED', $2, $3, $4, 1, $5, $6)`,
    [bagId, c.bagFactory.address.toLowerCase(), c.adapter.address.toLowerCase(), tx, deriveOnChainBagId(creator, ref), creator],
  );
  await q.query("update bags set status = 'ACTIVE' where id = $1", [bagId]);
  await q.query('commit');
  q.release();

  store = new AutomationStore(db.admin);
  await store.migrate();
  await new PostgresKeeperStore(db.admin).migrate();

  const codeHash = async (address: Hex) => keccak256((await c.publicClient.getCode({ address }))!);
  const usdPrice: Record<string, bigint> = { [c.usdg.address.toLowerCase()]: big(1), [c.nvda.address.toLowerCase()]: big(200), [c.tsla.address.toLowerCase()]: big(400) };
  chain = {
    config: {
      chain: 'robinhood', chainId: c.chainId, keeper: c.keeper.account.address.toLowerCase() as Hex, stable: { address: c.usdg.address, symbol: 'USDG', decimals: 6 },
      dca: { address: c.executor.address.toLowerCase() as Hex, codeHash: await codeHash(c.executor.address) },
      rebalance: { address: rebalancer.executor.address.toLowerCase() as Hex, codeHash: await codeHash(rebalancer.executor.address) }, feeds, rebalanceFeeds: feeds,
    },
    publicClient: c.publicClient as never,
    walletClient: c.keeper as never,
    routesFor: () => async (tokenIn, tokenOut, amountIn) => {
      const [i, o] = [tokenIn.toLowerCase(), tokenOut.toLowerCase()];
      const dec = (t: string) => big(10) ** big(t === c.usdg.address.toLowerCase() ? 6 : 18);
      const price = i === c.usdg.address.toLowerCase() ? market : big(100);
      if (usdPrice[i] === undefined || usdPrice[o] === undefined) return null; // no pool for it here
      const out = (big(100) * amountIn * usdPrice[i] * dec(o)) / (price * usdPrice[o] * dec(i));
      return { routeData: encodeAbiParameters([{ type: 'uint256' }], [big(3000)]), amountOut: i === c.usdg.address.toLowerCase() && !rebalancing ? out : (out * big(9990)) / big(10_000) };
    },
    nativeUsd: async () => big(1) * E18,
    maxRunCostWei: null,
  };
  deps = { admin: db.client, store, chain, nowSeconds: () => clock };
  clock = await time();
});
let rebalancing = false;
/** What the assets cost now, in percent of their price at the start. */
let market = BigInt(100);
let clock = 0;
afterAll(async () => {
  await db?.drop();
});

describe('automatic buying', () => {
  const input = { amountPerRun: '100', runs: 3, period: 'DAILY', priceLimitPercent: 10 };
  let planId: Hex;

  it('refuses limits BAG does not offer, terms that were changed, and a signature by someone else', async () => {
    await expect(preparePlan(deps, session(), bagId, 'DCA', { ...input, amountPerRun: '0.5' })).rejects.toThrow(/smallest automatic purchase/);
    await expect(preparePlan(deps, session(), bagId, 'DCA', { ...input, runs: 4000 })).rejects.toThrow(/number of purchases/);
    const p = await preparePlan(deps, session(), bagId, 'DCA', input);
    expect(p.approvals).toEqual([{ token: c.usdg.address, symbol: 'USDG', spender: c.executor.address.toLowerCase(), amountRaw: USDG(300) }]);
    const { authorization, signature } = await sign(p, false);
    const changed = { ...(authorization as any), recipient: c.other.account.address };
    await expect(submitPlan(deps, session(), bagId, 'DCA', changed, signature)).rejects.toThrow(/not the ones BAG prepared/);
    await expect(submitPlan(deps, session(), bagId, 'DCA', { nonsense: 1 }, signature)).rejects.toThrow(/cannot be read/);
    const foreign = await c.other.signTypedData({ account: c.other.account, ...(p.typedData as any) });
    await expect(submitPlan(deps, session(), bagId, 'DCA', authorization, foreign)).rejects.toThrow(/signature does not match/);
    expect(await store.forUser(userId)).toEqual([]);
  });

  it('buys once per day within the signed budget and books each purchase once it is deep enough', async () => {
    const { authorization, signature } = await sign(await preparePlan(deps, session(), bagId, 'DCA', input));
    const plan = await submitPlan(deps, session(), bagId, 'DCA', authorization, signature);
    planId = plan.id;
    expect((await submitPlan(deps, session(), bagId, 'DCA', authorization, signature)).id).toBe(planId); // sent twice: one plan
    await expect(preparePlan(deps, session(), bagId, 'DCA', input)).rejects.toThrow(PlanConflictError);

    const before = await wallet();
    await mine(1);
    await pass();
    expect((await wallet()).usdg).toBe(before.usdg - USDG(100));
    await later(60);
    expect((await pass()).booked).toBe(0); // bought, not deep enough yet
    expect(await holdings()).toEqual({ nvda: big(0), tsla: big(0) });
    await mine(70);
    await later(60);
    expect(await pass()).toMatchObject({ booked: 1, problems: [] });
    const after = await wallet();
    expect(await holdings()).toEqual({ nvda: after.nvda - before.nvda, tsla: after.tsla - before.tsla });
    await later(60);
    expect((await pass()).booked).toBe(0);
    expect((await wallet()).usdg).toBe(before.usdg - USDG(100)); // still one purchase in this window

    const { rows } = await db.admin.query('select status, provider_id, deposit_amount, steps from purchase_intents where user_id = $1', [userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'COMPLETED', provider_id: 'bag-dca' });
    const position = await db.admin.query('select shares_raw, cost_basis_quote from bag_investor_positions where user_id = $1 and bag_id = $2', [userId, bagId]);
    expect(Number(position.rows[0].cost_basis_quote)).toBe(100);
    expect(big(position.rows[0].shares_raw) > big(0)).toBe(true);

    await later(DAY);
    await pass();
    expect((await wallet()).usdg).toBe(before.usdg - USDG(200));
    expect(await planView(deps, (await store.get(planId))!)).toMatchObject({ terms: { perRun: '100', total: '300', runs: 3 }, active: true });
  });

  it('the owner stops it: the bot sends nothing more, and the revoke transaction ends it on chain', async () => {
    await mine(70);
    await later(60);
    await pass();
    const before = await wallet();
    await expect(stopPlan(deps, { userId: '00000000-0000-4000-8000-000000000000', walletAddress: owner() }, bagId, planId)).rejects.toThrow(/not found/);
    const { revoke, approvals } = await stopPlan(deps, session(), bagId, planId);
    // One of three purchases is still open: its approval is what is left, and nothing else needs it.
    expect(approvals).toEqual([{ token: c.usdg.address.toLowerCase(), symbol: 'USDG', spender: c.executor.address.toLowerCase(), left: '100', keepRaw: big(0), keep: '0' }]);
    await later(DAY);
    await pass();
    expect((await wallet()).usdg).toBe(before.usdg);
    expect(await store.get(planId)).toMatchObject({ state: 'STOPPED', active: false });
    await c.owner.sendTransaction({ to: revoke.to, data: revoke.data });
    expect(((await c.executor.read.getState([c.owner.account.address, planId])) as { revoked: boolean }).revoked).toBe(true);
    // Ending the signature leaves the approval; taking it back is its own transaction.
    const view = async () => planView(deps, (await store.get(planId))!);
    expect(await view()).toMatchObject({ revoked: true, approvals: [{ left: '100' }] });
    await (await c.viem.getContractAt('DcaToken', approvals![0].token, { client: { wallet: c.owner } })).write.approve([approvals![0].spender, approvals![0].keepRaw]);
    expect(await view()).toMatchObject({ revoked: true, approvals: [] });
  });

  it('with the bot gone the owner can still run a due purchase, and BAG books it when it returns', async () => {
    clock = await time();
    const { authorization, signature } = await sign(await preparePlan(deps, session(), bagId, 'DCA', { ...input, runs: 1 }));
    const plan = await submitPlan(deps, session(), bagId, 'DCA', authorization, signature);
    const before = await holdings();
    const tx = await runPlanNow(deps, session(), bagId, plan.id);
    await c.owner.sendTransaction({ to: tx.to, data: tx.data });
    await mine(70);
    await later(60);
    expect((await pass()).booked).toBe(1);
    expect((await holdings()).nvda).toBeGreaterThan(before.nvda);
    expect(await store.get(plan.id)).toMatchObject({ state: 'COMPLETED', active: false });
  });

  it('a plan by price waits, buys once the Bag is cheap enough, and waits again when it is not', async () => {
    const setMarket = async (percent: number) => {
      market = big(percent);
      await c.router.write.setRate([c.nvda.address, E18, USDG(2 * percent)]);
      await c.router.write.setRate([c.tsla.address, E18, USDG(4 * percent)]);
      feedUsd[0] = 2 * percent;
      feedUsd[1] = 4 * percent;
      await later(60);
    };
    clock = await time();
    const byPrice = { amountPerRun: '50', runs: 2, period: 'DAILY', priceDropPercent: 10, days: 60 };
    await expect(preparePlan(deps, session(), bagId, 'DCA', { ...byPrice, priceDropPercent: 95 })).rejects.toThrow(/price drop/);
    await expect(preparePlan(deps, session(), bagId, 'DCA', { ...byPrice, days: 1 })).rejects.toThrow(/number of purchases/);
    await expect(preparePlan(deps, session(), bagId, 'DCA', { ...byPrice, days: 400 })).rejects.toThrow(/number of days/);
    const prepared = await preparePlan(deps, session(), bagId, 'DCA', byPrice);
    expect(prepared.summary).toMatchObject({ perRun: '50', total: '100', dropBps: 1000, targetCost: '45' });
    const { authorization, signature } = await sign(prepared);
    const longer = { ...(authorization as any), schedule: { ...(authorization as any).schedule, expiresAt: big(clock + 400 * DAY) } };
    await expect(submitPlan(deps, session(), bagId, 'DCA', longer, signature)).rejects.toThrow(/not ones BAG offers/);
    const plan = await submitPlan(deps, session(), bagId, 'DCA', authorization, signature);
    const start = (await wallet()).usdg;

    await later(60);
    await pass();
    expect(await store.get(plan.id)).toMatchObject({ state: 'WAITING_PRICE', active: true, detail: 'the basket costs 11.2% more than your target' });
    await expect(runPlanNow(deps, session(), bagId, plan.id)).rejects.toThrow(/more than your target/); // the owner's own run is held to it too
    await setMarket(92);
    await pass();
    expect((await wallet()).usdg).toBe(start);

    await later(12 * DAY);
    await setMarket(89);
    expect(await pass()).toMatchObject({ problems: [] });
    expect((await wallet()).usdg).toBe(start - USDG(50));
    await mine(70);
    await later(60);
    expect((await pass()).booked).toBe(1);
    expect((await wallet()).usdg).toBe(start - USDG(50)); // still cheap, but one purchase a day
    expect(await planView(deps, (await store.get(plan.id))!)).toMatchObject({ runs: 1, missed: [], terms: { dropBps: 1000, targetCost: '45' } });

    await setMarket(100);
    await later(2 * DAY);
    await pass();
    expect((await wallet()).usdg).toBe(start - USDG(50));
    const { revoke } = await stopPlan(deps, session(), bagId, plan.id);
    await c.owner.sendTransaction({ to: revoke.to, data: revoke.data });
  });
});

describe('automatic rebalancing', () => {
  const input = { maxPerRunUsd: '500', maxTotalUsd: '1000', days: 30, minDriftPercent: 5, maxCostPercent: 1, cooldownHours: 24 };
  let planId: Hex;

  it('leaves a position on target alone', async () => {
    rebalancing = true;
    clock = await time();
    // Tokens the owner held before are kept out of the position.
    await c.nvda.write.mint([owner(), E18]);
    const p = await preparePlan(deps, session(), bagId, 'REBALANCE', input);
    expect((p.authorization as any).assets[0].reserveRaw).toBe(E18);
    const { authorization, signature } = await sign(p);
    planId = (await submitPlan(deps, session(), bagId, 'REBALANCE', authorization, signature)).id;
    await pass();
    expect(await store.get(planId)).toMatchObject({ state: 'ON_TARGET', active: true });
  });

  it('waits while a rebalance would cost more than the owner allows, then runs once and books what moved', async () => {
    // NVDA doubles: 2/3 of the position.
    feedUsd[0] = 400;
    await rebalancer.adapter.write.setPrice([c.nvda.address, big(400) * E18]);
    const routes = chain.routesFor('0x');
    const priced = (bps: number) => () => async (i: Hex, o: Hex, a: bigint) => {
      const q = await routes!(i, o, a);
      const f = i.toLowerCase() === c.nvda.address.toLowerCase() ? big(2) : big(1);
      return { ...q!, amountOut: (q!.amountOut * f * big(bps)) / big(10_000) };
    };
    const before = { w: await wallet(), h: await holdings() };
    await later(60);
    await pass({ chain: { ...chain, routesFor: priced(9000) } });
    expect(await store.get(planId)).toMatchObject({ state: 'NOT_WORTH_IT' });
    expect(await wallet()).toEqual(before.w);

    await later(60);
    await pass({ chain: { ...chain, routesFor: priced(10_000) } });
    expect(await store.get(planId)).toMatchObject({ state: 'SENT' });
    // Recorded before anything else can read the sale as money leaving the position.
    const open = await db.admin.query("select status from rebalance_intents where user_id = $1", [userId]);
    expect(open.rows).toEqual([{ status: 'SUBMITTED' }]);
    const w = await wallet();
    expect(w.nvda).toBeLessThan(before.w.nvda);
    expect(w.tsla).toBeGreaterThan(before.w.tsla);

    await mine(70);
    await later(60);
    expect(await pass()).toMatchObject({ booked: 1, problems: [] });
    expect(await holdings()).toEqual({ nvda: before.h.nvda - (before.w.nvda - w.nvda), tsla: before.h.tsla + (w.tsla - before.w.tsla) });
    expect((await db.admin.query("select status from rebalance_intents where user_id = $1", [userId])).rows).toEqual([{ status: 'SUCCEEDED' }]);
    expect(await store.get(planId)).toMatchObject({ state: 'COOLDOWN', active: true });
    expect(await planView(deps, (await store.get(planId))!)).toMatchObject({ runs: 1, history: [{ booked: true }] });
  });

  it('does not touch tokens that arrived in the wallet from elsewhere', async () => {
    const before = await wallet();
    await c.tsla.write.mint([owner(), E18]);
    await later(25 * HOUR);
    await pass();
    expect(await store.get(planId)).toMatchObject({ state: 'EXTRA_TOKENS' });
    expect((await wallet()).nvda).toBe(before.nvda);
  });

  it('waits while part of the position is away, for example earning in Aave, for the bot and the owner alike', async () => {
    const away = await c.viem.getContractAt('DcaToken', c.tsla.address, { client: { wallet: c.owner } });
    const [other] = [c.creator.account.address];
    await away.write.transfer([other, E18 + (await holdings()).tsla / big(2)]);
    const before = await wallet();
    await later(HOUR);
    await pass();
    expect(await store.get(planId)).toMatchObject({ state: 'MISSING_TOKENS', active: true });
    await expect(runPlanNow(deps, session(), bagId, planId)).rejects.toThrow(/paused: part of this position's TSLA/);
    expect(await wallet()).toEqual(before);
  });
});
