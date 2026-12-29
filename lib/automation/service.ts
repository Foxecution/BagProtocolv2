import type { SupabaseClient } from '@supabase/supabase-js';
import { encodeFunctionData, formatUnits, type Hex } from 'viem';
import { DCA_EXECUTOR_ABI, dcaAuthorizationId, dcaAuthorizationTypedData, dcaRunDue, summarizeDcaAuthorization, type DcaAuthorization } from '@/packages/bag-sdk/src/dca';
import { REBALANCE_EXECUTOR_ABI, rebalanceAuthorizationId, rebalanceAuthorizationTypedData, type RebalanceAuthorization } from '@/packages/bag-sdk/src/rebalance';
import { createViemKeeperChain } from '@/lib/dca/keeper/chain';
import { planRun } from '@/lib/dca/keeper/keeper';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { prepareRebalance, rebalanceState } from '@/lib/rebalance/keeper';
import {
  AutomationRefusal, automationContext, checkSubmittedDca, checkSubmittedRebalance, currentPosition, dcaApprovals, prepareDca, prepareRebalancePlan, priceDropBps, rebalanceApprovals, revokeTransaction,
  type Approval, type DcaInput, type PreparedTransaction, type RebalanceInput,
} from './build';
import { leftoverApprovals, type LeftoverApproval } from './approvals';
import { readExecutor, type AutomationChain } from './chain';
import { dcaKeeper, positionMismatch } from './runner';
import { PlanConflictError, type AutomationStore, type DcaPlan, type Plan, type PlanKind } from './store';

// What the app's automation routes do. Every write is the owner's own: nothing here signs, and a plan only exists
// with the owner's signature over exactly the terms this server built.

export interface Session {
  userId: string;
  walletAddress: string;
}
export interface Deps {
  admin: SupabaseClient;
  store: AutomationStore;
  chain: AutomationChain;
  nowSeconds?: () => number;
}

const now = (d: Deps) => d.nowSeconds?.() ?? Math.floor(Date.now() / 1000);

export interface PreparedPlan {
  kind: PlanKind;
  id: Hex;
  authorization: DcaAuthorization | RebalanceAuthorization;
  typedData: ReturnType<typeof dcaAuthorizationTypedData> | ReturnType<typeof rebalanceAuthorizationTypedData>;
  approvals: Approval[];
  /** For the owner's eyes before signing. */
  summary: Record<string, unknown>;
}

const refuseConflict = async (d: Deps, s: Session, bagId: string, kind: PlanKind) => {
  if ((await d.store.forUser(s.userId, bagId)).some((p) => p.kind === kind && p.active)) throw new PlanConflictError();
};

export async function preparePlan(d: Deps, s: Session, bagId: string, kind: PlanKind, input: unknown): Promise<PreparedPlan> {
  if (!input || typeof input !== 'object') throw new AutomationRefusal('The limits are missing.', 400);
  const { config } = d.chain;
  const c = await automationContext(d.admin, d.chain, kind, s, bagId);
  await refuseConflict(d, s, c.bagId, kind);
  const deployment = { chainId: config.chainId, executor: c.executor };
  if (kind === 'DCA') {
    const authorization = await prepareDca(c, input as DcaInput, now(d));
    const id = dcaAuthorizationId(authorization, deployment);
    const sum = summarizeDcaAuthorization(authorization);
    const usd = (x: bigint) => formatUnits(x, config.stable.decimals);
    return {
      kind, id, authorization, typedData: dcaAuthorizationTypedData(authorization, deployment),
      approvals: await dcaApprovals(d.store, s.userId, authorization, id, c.executor, config.stable.symbol, (p) => dcaSpent(d.store, p)),
      summary: {
        perRun: usd(sum.perRunRaw), total: usd(sum.totalBudgetRaw), symbol: config.stable.symbol, runs: sum.runs, startsAt: Number(sum.startsAt), expiresAt: Number(sum.expiresAt),
        periodSeconds: Number(sum.periodSeconds), ...priceTarget(authorization, usd),
        assets: sum.assets.map((a) => ({ symbol: a.symbol, weightBps: a.weightBps, amount: usd(a.legInputRaw), maxPrice: usd(a.maxPriceRaw), oracle: a.priceFeed !== null })),
      },
    };
  }
  const authorization = await prepareRebalancePlan(d.admin, c, s.userId, input as RebalanceInput, now(d));
  const id = rebalanceAuthorizationId(authorization, deployment);
  const [approvals, position] = await Promise.all([rebalanceApprovals(d.store, d.chain, s.userId, authorization, id, c.executor), currentPosition(d.chain, authorization)]);
  return {
    kind, id, authorization, typedData: rebalanceAuthorizationTypedData(authorization, deployment), approvals,
    summary: { ...rebalanceTerms(authorization), positionUsd: position && formatUnits(position.nav, 18), driftBps: position && Number(position.maxDriftBps) },
  };
}

export async function submitPlan(d: Deps, s: Session, bagId: string, kind: PlanKind, submitted: unknown, signature: unknown): Promise<Plan> {
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130,8192}$/.test(signature)) throw new AutomationRefusal('The signature is missing.', 400);
  const { config, publicClient } = d.chain;
  const c = await automationContext(d.admin, d.chain, kind, s, bagId);
  const deployment = { chainId: config.chainId, executor: c.executor };
  const checked = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof AutomationRefusal) throw e;
      throw new AutomationRefusal('These terms cannot be read. Start again.', 400); // malformed input: hashing or arithmetic threw
    }
  };
  const base = { chain: config.chain, chainId: config.chainId, executor: c.executor, userId: s.userId, bagId: c.bagId, signature: signature as Hex };
  if (kind === 'DCA') {
    const authorization = checked(() => checkSubmittedDca(c, submitted as DcaAuthorization, now(d)));
    const id = dcaAuthorizationId(authorization, deployment).toLowerCase() as Hex;
    if (!(await d.store.get(id))) await refuseConflict(d, s, c.bagId, kind);
    const allowed = new Set(c.assets.map((a) => a.asset.toLowerCase()));
    const { keeper } = await dcaKeeper({ ...d, assetAllowed: (a) => allowed.has(a.toLowerCase()) });
    // Checks the signature through the chain. A job without a plan row is never run (AutomationStore.isStopped).
    const job = await keeper.addJob({ authorization, ownerSignature: signature as Hex, deployment }).catch((e) => {
      throw /signature does not match/.test((e as Error).message) ? new AutomationRefusal('The signature does not match these terms.', 400) : e;
    });
    return d.store.insert({ ...base, kind, id, authorization, fromBlock: job.fromBlock });
  }
  const authorization = checked(() => checkSubmittedRebalance(c, submitted as RebalanceAuthorization, now(d)));
  const id = rebalanceAuthorizationId(authorization, deployment).toLowerCase() as Hex;
  const ok = await publicClient.verifyTypedData({ address: authorization.owner, ...rebalanceAuthorizationTypedData(authorization, deployment), signature: signature as Hex } as never);
  if (!ok) throw new AutomationRefusal('The signature does not match these terms.', 400);
  return d.store.insert({ ...base, kind, id, authorization, fromBlock: await publicClient.getBlockNumber() });
}

async function ownPlan(d: Pick<Deps, 'store'>, s: Session, bagId: string, planId: string): Promise<Plan> {
  const plan = /^0x[0-9a-fA-F]{64}$/.test(planId) ? await d.store.get(planId) : null;
  if (!plan || plan.userId !== s.userId || plan.bagId !== bagId.toLowerCase()) throw new AutomationRefusal('Plan not found.', 404);
  return plan;
}

/**
 * The bot stops at once. `revoke` ends the authorization on chain as well, and `approvals` are the token approvals to
 * take back: separate transactions of the owner. `approvals` is null when they could not be read; planView shows them.
 */
export async function stopPlan(d: Pick<Deps, 'store' | 'chain'>, s: Session, bagId: string, planId: string): Promise<{ revoke: PreparedTransaction; approvals: LeftoverApproval[] | null }> {
  const { id } = await ownPlan(d, s, bagId, planId);
  await d.store.stop(id, s.userId);
  const plan = await ownPlan(d, s, bagId, id);
  return { revoke: revokeTransaction(plan), approvals: await leftoverApprovals(d.store, d.chain, plan, (p) => dcaSpent(d.store, p)).catch(() => null) };
}

/** The due run as a transaction the owner sends without the bot. */
export async function runPlanNow(d: Deps, s: Session, bagId: string, planId: string): Promise<PreparedTransaction> {
  const plan = await ownPlan(d, s, bagId, planId);
  if (!plan.active) throw new AutomationRefusal('This plan has ended.');
  const { config, publicClient } = d.chain;
  const executor = plan.kind === 'DCA' ? config.dca : config.rebalance;
  if (!executor || executor.address !== plan.executor) throw new AutomationRefusal('This plan belongs to an older contract.');
  const routes = d.chain.routesFor((await readExecutor(publicClient, config.chain, executor)).swapRouter);
  if (!routes) throw new AutomationRefusal('No route search is available for this network.', 503);
  const deployment = { chainId: plan.chainId, executor: plan.executor };
  if (plan.kind === 'REBALANCE') {
    const mismatch = await positionMismatch(d, plan);
    if (mismatch) throw new AutomationRefusal(`This plan is paused: ${mismatch.detail}.`);
    const step = await prepareRebalance(plan.authorization, plan.signature, deployment, { publicClient, routes, nativeUsd: d.chain.nativeUsd }, plan.authorization.owner);
    if (!step.run) throw new AutomationRefusal(`Nothing to do now: ${step.detail ?? step.state}.`);
    return { to: plan.executor, value: '0', chainId: plan.chainId, data: encodeFunctionData({ abi: REBALANCE_EXECUTOR_ABI, functionName: 'execute', args: [plan.authorization, step.run, plan.signature] }) };
  }
  const chain = createViemKeeperChain({ publicClient, routes });
  const [{ timestamp }, state] = await Promise.all([chain.head(), chain.getState(plan.executor, plan.authorization.owner, plan.id)]);
  const due = dcaRunDue(plan.authorization, state, timestamp);
  if (due.state !== 'DUE') throw new AutomationRefusal('No purchase is due right now.');
  const run = await planRun(chain, plan.executor, plan.authorization, 100);
  if (!run.ok) throw new AutomationRefusal(`This purchase cannot run now: ${run.detail}.`);
  return {
    to: plan.executor, value: '0', chainId: plan.chainId,
    data: encodeFunctionData({
      abi: DCA_EXECUTOR_ABI, functionName: 'execute',
      args: [plan.authorization, { authorizationId: plan.id, window: due.window!, deadline: timestamp + BigInt(600), routes: run.routes, minOutFloors: run.floors }, plan.signature],
    }),
  };
}

const dcaSpent = async (store: AutomationStore, p: DcaPlan): Promise<bigint> => (await new PostgresKeeperStore(store.pool, p.chainId).get(p.id))?.observed?.spent ?? BigInt(0);

/** The price condition in the owner's words: what the basket of one purchase may cost, when it cost `perRun` at signing. */
const priceTarget = (a: DcaAuthorization, units: (x: bigint) => string) => {
  const dropBps = priceDropBps(a.schedule.minValueBps);
  return { dropBps, targetCost: dropBps === null ? null : units((a.schedule.amountPerRun * BigInt(10_000 - dropBps)) / BigInt(10_000)) };
};

const rebalanceTerms = (a: RebalanceAuthorization) => ({
  maxPerRunUsd: formatUnits(a.limits.maxPerRunUsd, 18), maxTotalUsd: formatUnits(a.limits.maxTotalUsd, 18), minDriftBps: a.limits.minDriftBps, maxCostBps: a.limits.maxCostBps,
  cooldownSeconds: Number(a.limits.cooldownSeconds), startsAt: Number(a.limits.startsAt), expiresAt: Number(a.limits.expiresAt),
});

/** What the panel shows for one plan. No signature, no other user's data. */
export async function planView(d: Pick<Deps, 'store' | 'chain'>, plan: Plan) {
  // A stopped plan: is the signature still usable on chain (by its owner, or by a bot BAG no longer controls)?
  const revoked = plan.state !== 'STOPPED' ? null : await d.chain.publicClient
    .readContract({ address: plan.executor, abi: plan.kind === 'DCA' ? DCA_EXECUTOR_ABI : REBALANCE_EXECUTOR_ABI, functionName: 'getState', args: [plan.authorization.owner, plan.id] } as never)
    .then((s) => (s as { revoked: boolean }).revoked, () => null);
  const approvals = await leftoverApprovals(d.store, d.chain, plan, (p) => dcaSpent(d.store, p));
  const base = { revoked, approvals, id: plan.id, state: plan.state, detail: plan.detail, active: plan.active, createdAt: plan.createdAt, executor: plan.executor };
  if (plan.kind === 'REBALANCE') {
    const st = plan.active ? await rebalanceState(d.chain.publicClient, plan.authorization, { chainId: plan.chainId, executor: plan.executor }).catch(() => null) : null;
    return { ...base, kind: 'REBALANCE' as const, terms: rebalanceTerms(plan.authorization), runs: st?.runs ?? plan.booked.length, movedUsd: st && formatUnits(st.soldUsd, 18), history: plan.sent.map((hash) => ({ hash, booked: plan.booked.includes(hash) })) };
  }
  const job = await new PostgresKeeperStore(d.store.pool, plan.chainId).get(plan.id);
  const s = plan.authorization.schedule;
  const units = (x: bigint) => formatUnits(x, d.chain.config.stable.decimals);
  const live = (job?.confirmed ?? []).filter((c) => !c.reorged);
  return {
    ...base,
    kind: 'DCA' as const,
    terms: { perRun: units(s.amountPerRun), total: units(s.totalBudget), symbol: d.chain.config.stable.symbol, runs: s.maxRuns, periodSeconds: Number(s.periodSeconds), startsAt: Number(s.startsAt), expiresAt: Number(s.expiresAt), ...priceTarget(plan.authorization, units) },
    runs: live.length,
    spent: units(job?.observed?.spent ?? BigInt(0)),
    nextAt: job?.nextDueAt == null ? null : Number(job.nextDueAt),
    history: live.map((c) => ({ hash: c.hash, booked: plan.booked.includes(c.hash.toLowerCase() as Hex) })),
    // A plan that waits for a price skips nothing: most days are simply not cheap enough.
    missed: (s.minValueBps > 0 ? [] : job?.missed ?? []).slice(-20).map((m) => ({ at: Number(s.startsAt + m.window * s.periodSeconds), reason: m.reason })),
  };
}
