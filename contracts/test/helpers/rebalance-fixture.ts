import assert from 'node:assert/strict';
import { parseEventLogs, type Hex } from 'viem';
import { E18, setup } from './dca-fixture';
import {
  planRebalance,
  REBALANCE_EXECUTOR_ABI,
  rebalanceAuthorizationId,
  rebalanceAuthorizationTypedData,
  rebalancePosition,
  rebalancePrice,
  type RebalanceAuthorization,
} from '../../../packages/bag-sdk/src/rebalance';

// BagRebalanceExecutor on the local Hardhat EVM: real BagFactory/Bag/StrategyRegistry, mock swap adapter and feeds.
// The market: NVDA 200 USD, TSLA 400 USD, target 50/50.

export const E8 = 10n ** 8n;
export const HOUR = 3600n;
export type Trade = { assetIndex: bigint; amount: bigint; minOut: bigint; route: Hex };

export async function fixture(o: { nvda?: bigint; tsla?: bigint; costBps?: bigint; limits?: Partial<RebalanceAuthorization['limits']> } = {}) {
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
export const edit = (a: RebalanceAuthorization, f: (x: RebalanceAuthorization) => void) => {
  const x = structuredClone(a);
  f(x);
  return x;
};
