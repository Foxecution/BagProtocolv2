import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { dcaKeeper, runAutomationPass } from '@/lib/automation/runner';
import { fromBigJson, toBigJson } from '@/lib/automation/json';
import type { AutomationChain } from '@/lib/automation/chain';
import type { Deps } from '@/lib/automation/service';
import { AutomationStore } from '@/lib/automation/store';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { createTestDatabase, type TestDatabase } from '@/lib/server/__tests__/integration/pg-harness';
import { YIELD_VAULTS } from '@/lib/config/yield-vaults';
import { attachPlanYield, automationBeforeRun, detachPlanYield, planYield, yieldConfig, type YieldConfig } from '../automation';
import { yieldAuthorizationForDca, yieldTypedData } from '../terms';

const BASE_VAULT = YIELD_VAULTS.find((v) => v.chain === 'base')!;
const ROBINHOOD_VAULT = YIELD_VAULTS.find((v) => v.chain === 'robinhood')!;

// The app's scheduled pass buying with money from a vault: a real PostgreSQL, the real DCA executor and
// BagYieldTopUp on Hardhat's in-process EVM, a mock vault and market. NOT a real network.

const big = BigInt;
const session = { userId: '11111111-1111-4111-8111-111111111111', walletAddress: '' };
const bagId = '22222222-2222-4222-8222-222222222222';
let db: TestDatabase;
let c: any; // Hardhat's own fixture (outside the app's TypeScript project)
let store: AutomationStore;
let chain: AutomationChain;
let deps: Deps;
let vault: any;
let y: YieldConfig;
let planId: Hex;
const problems: string[] = [];
const owner = () => c.owner.account.address as Hex;
const usdg = () => c.bal(c.usdg, owner()) as Promise<bigint>;

beforeAll(async () => {
  db = await createTestDatabase({ mode: 'fresh' });
  c = await (await import(/* @vite-ignore */ path.resolve('contracts/test/helpers/dca-fixture.ts'))).setup();
  session.walletAddress = owner().toLowerCase();
  vault = await c.viem.deployContract('YieldVaultMock', [c.usdg.address]);
  const topUp = await c.viem.deployContract('BagYieldTopUp', []);
  const codeHash = async (address: Hex) => keccak256((await c.publicClient.getCode({ address }))!);
  y = {
    vault: { ...ROBINHOOD_VAULT, address: vault.address, asset: { address: c.usdg.address, symbol: 'USDG', decimals: 6 } },
    topUp: topUp.address, codeHash: await codeHash(topUp.address), caller: c.other.account.address.toLowerCase() as Hex,
  };
  // Everything the owner has goes to the vault.
  await c.usdgAsOwner.write.approve([vault.address, await usdg()]);
  await vault.write.deposit([await usdg(), owner()], { account: c.owner.account });
  await vault.write.approve([topUp.address, big(10) ** big(30)], { account: c.owner.account });

  store = new AutomationStore(db.admin);
  await store.migrate();
  await new PostgresKeeperStore(db.admin).migrate();
  chain = {
    config: {
      chain: 'robinhood', chainId: c.chainId, keeper: c.keeper.account.address.toLowerCase() as Hex, stable: { address: c.usdg.address, symbol: 'USDG', decimals: 6 },
      dca: { address: c.executor.address.toLowerCase() as Hex, codeHash: await codeHash(c.executor.address) }, rebalance: null, feeds: {}, rebalanceFeeds: {},
    },
    publicClient: c.publicClient as never, walletClient: c.keeper as never,
    routesFor: () => async (_i, o, amountIn) => ({
      routeData: encodeAbiParameters([{ type: 'uint256' }], [big(3000)]),
      amountOut: (amountIn * big(10) ** big(12)) / big(o.toLowerCase() === c.tsla.address.toLowerCase() ? 400 : 200),
    }),
    nativeUsd: async () => null, maxRunCostWei: null,
  };
  deps = { admin: db.client, store, chain };
  const signature = await c.sign(c.auth);
  const { keeper } = await dcaKeeper({ store, chain, assetAllowed: () => true });
  const job = await keeper.addJob({ authorization: c.auth, ownerSignature: signature, deployment: { chainId: c.chainId, executor: c.executor.address } });
  planId = job.id;
  await store.insert({ kind: 'DCA', id: planId, chain: 'robinhood', chainId: c.chainId, executor: chain.config.dca!.address, userId: session.userId, bagId, authorization: c.auth, signature, fromBlock: job.fromBlock });
});
afterAll(async () => {
  await db?.drop();
});

const signLimits = async (over: object = {}, signer = c.owner) => {
  const { offer } = fromBigJson<Awaited<ReturnType<typeof planYield>>>(toBigJson(await planYield(deps, session, bagId, planId, y)));
  const authorization = {
    ...yieldAuthorizationForDca({ owner: owner(), vault: offer!.vaultAddress, asset: c.usdg.address, allowedCaller: offer!.caller, schedule: offer!.schedule, assetsPerShare: await vault.read.convertToAssets([big(10) ** big(18)]), nonce: big(1) }),
    ...over,
  };
  const signature = await signer.signTypedData({ account: signer.account, ...(yieldTypedData(authorization, { chainId: c.chainId, topUp: offer!.topUp }) as any) });
  return fromBigJson<object>(toBigJson({ authorization, signature }));
};
const passAt = async (t: bigint) => {
  await c.testClient.setNextBlockTimestamp({ timestamp: t });
  await c.testClient.mine({ blocks: 1 });
  await db.admin.query('update dca_keeper.jobs set next_check_at = now()');
  const beforeRun = await automationBeforeRun(store, chain, (m) => problems.push(m), y, c.other as never);
  return runAutomationPass({ admin: db.client, store, chain, deadlineMs: Date.now() + 60_000, beforeRun });
};
const s = () => c.auth.schedule.startsAt as bigint;
const DAY = big(86_400);

it('takes only this plan’s own limits, signed by its owner', async () => {
  expect(await planYield(deps, session, bagId, planId, y)).toMatchObject({ attached: false, offer: { vaultAddress: vault.address } });
  await expect(planYield(deps, { ...session, userId: bagId }, bagId, planId, y)).rejects.toThrow(/not found/);
  await expect(attachPlanYield(deps, session, bagId, planId, null, y)).rejects.toThrow(/not the ones of this plan/);
  await expect(attachPlanYield(deps, session, bagId, planId, await signLimits({ maxTotalAssets: big(10) ** big(15) }), y)).rejects.toThrow(/not the ones of this plan/);
  await expect(attachPlanYield(deps, session, bagId, planId, await signLimits({}, c.other), y)).rejects.toThrow(/signature does not match/);
  expect((await planYield(deps, session, bagId, planId, y)).attached).toBe(false);
});

it('without it an empty wallet buys nothing; with it each pass funds one purchase; after turning it off, nothing again', async () => {
  await passAt(s() + big(100));
  expect(await store.get(planId)).toMatchObject({ state: 'FUNDING_SHORTAGE' });

  await attachPlanYield(deps, session, bagId, planId, await signLimits(), y);
  expect((await planYield(deps, session, bagId, planId, y)).attached).toBe(true);
  const shares = await vault.read.balanceOf([owner()]);
  await passAt(s() + big(200));
  expect(await store.get(planId)).toMatchObject({ state: 'PENDING_TX' });
  expect(await c.bal(c.nvda, c.auth.recipient)).toBeGreaterThan(big(0));
  expect(await usdg()).toBe(big(0));
  expect(shares - (await vault.read.balanceOf([owner()]))).toBe(big(10) * big(10) ** big(18)); // 10 USDG at 1.00

  await passAt(s() + big(300)); // same day: neither bought nor withdrawn again
  expect(shares - (await vault.read.balanceOf([owner()]))).toBe(big(10) * big(10) ** big(18));

  await detachPlanYield(deps, session, bagId, planId);
  await passAt(s() + DAY + big(400));
  expect(await store.get(planId)).toMatchObject({ state: 'FUNDING_SHORTAGE' });
  expect(problems).toEqual([]);
});

it('a wrong contract or a shared key turns yield off and says so; purchases go on without it', async () => {
  const seen: string[] = [];
  const hook = (over: Partial<YieldConfig>) => automationBeforeRun(store, chain, (m) => seen.push(m), { ...y, ...over }, c.other as never);
  expect(await hook({ codeHash: `0x${'0'.repeat(64)}` })).toBeUndefined();
  expect(await hook({ caller: chain.config.keeper })).toBeUndefined();
  expect(seen).toEqual([expect.stringMatching(/not the reviewed build/), expect.stringMatching(/must not be the automation keeper/)]);
  await expect(planYield(deps, session, bagId, planId, { ...y, codeHash: `0x${'0'.repeat(64)}` })).rejects.toThrow(/reviewed build/);
});

it('is off unless the feature, the contract and its caller are all configured', () => {
  const v = ROBINHOOD_VAULT;
  const env = { YIELD_TOP_UP_ADDRESS_ROBINHOOD: y.topUp, YIELD_TOP_UP_CODE_HASH_ROBINHOOD: y.codeHash, YIELD_CALLER_ADDRESS: y.caller };
  expect(yieldConfig('robinhood', v.asset.address, env)).toBeNull();
  vi.stubEnv('NEXT_PUBLIC_IDLE_YIELD', 'true');
  expect(yieldConfig('robinhood', v.asset.address, env)).toMatchObject({ vault: v });
  expect(yieldConfig('base', BASE_VAULT.asset.address, env)).toBeNull();
  expect(yieldConfig('robinhood', v.asset.address, { ...env, YIELD_CALLER_ADDRESS: '' })).toBeNull();
  vi.unstubAllEnvs();
});
