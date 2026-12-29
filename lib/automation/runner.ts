import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Chain, Hex, PublicClient, Transport } from 'viem';
import { REBALANCE_EXECUTOR_ABI } from '@/packages/bag-sdk/src/rebalance';
import { createViemKeeperChain, KeeperRpcError } from '@/lib/dca/keeper/chain';
import { DcaKeeper, type BeforeRun, type KeeperAlert } from '@/lib/dca/keeper/keeper';
import { PostgresKeeperStore } from '@/lib/dca/keeper/postgres-store';
import { TERMINAL_STATES } from '@/lib/dca/keeper/types';
import { REBALANCE_TERMINAL, rebalanceState, stepRebalance } from '@/lib/rebalance/keeper';
import { hasOpenRebalance } from '@/lib/server/rebalance-execution';
import { findActiveRedeemIntentForBag } from '@/lib/server/redeem-intent-repo';
import { bookDcaRun, bookRebalanceRun, closeLostRebalance, recordSentRebalance, type BookOutcome } from './booking';
import { trackedHoldings, walletBalances } from './build';
import { readExecutor, type AutomationChain } from './chain';
import type { AutomationStore, DcaPlan, Plan, RebalancePlanRow } from './store';

// -----------------------------------------------------------------------------
// One pass over every signed plan of one chain: buy what is due, rebalance what
// is worth it, then book the runs that are buried deep enough. Called by the
// scheduled function; one pass at a time (AutomationStore.exclusive).
//
// If nothing ever calls this again, nothing is bought and nothing moves: the
// money is in the owner's wallet the whole time, and missed runs are not made up.
// -----------------------------------------------------------------------------

export interface PassOptions {
  admin: SupabaseClient;
  store: AutomationStore;
  chain: AutomationChain;
  /** Unix ms after which no new plan is started. */
  deadlineMs: number;
  /** Blocks on top of a run before it is booked. */
  bookingDepth?: bigint;
  /** See KeeperOptions.beforeRun. */
  beforeRun?: (run: BeforeRun) => Promise<void>;
  onAlert?: (message: string) => void;
}

export interface PassReport {
  chain: string;
  mode: 'SEND' | 'PAPER';
  dca: number;
  rebalance: number;
  booked: number;
  problems: string[];
}

const message = (e: unknown) => ((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? 'error').split('\n')[0].replace(/https?:\/\/\S+/g, '<url>').slice(0, 300);

/** The DCA keeper of one chain, on the automation database. */
export async function dcaKeeper(o: Pick<PassOptions, 'store' | 'chain' | 'beforeRun'> & { assetAllowed: (asset: Hex) => boolean; onAlert?: (a: KeeperAlert) => void; batch?: number }): Promise<{ keeper: DcaKeeper; jobs: PostgresKeeperStore }> {
  const { config, publicClient, walletClient, maxRunCostWei } = o.chain;
  if (!config.dca) throw new Error(`Automatic buying is not available on ${config.chain}.`);
  const { swapRouter } = await readExecutor(publicClient, config.chain, config.dca);
  const routes = o.chain.routesFor(swapRouter);
  if (!routes) throw new Error(`No route search for the swap contract ${swapRouter}.`);
  const jobs = new PostgresKeeperStore(o.store.pool, config.chainId);
  const keeper = new DcaKeeper({
    store: jobs,
    chain: createViemKeeperChain({ publicClient, walletClient, routes }),
    mode: walletClient ? 'SEND' : 'PAPER',
    holder: `bag-app-${randomUUID()}`,
    executorCodeHash: config.dca.codeHash,
    assetAllowed: o.assetAllowed,
    stopped: (id) => o.store.isStopped(id),
    batch: o.batch ?? 10,
    ...(maxRunCostWei !== null ? { maxRunCostWei } : {}),
    ...(o.beforeRun ? { beforeRun: o.beforeRun } : {}),
    ...(o.onAlert ? { onAlert: o.onAlert } : {}),
  });
  return { keeper, jobs };
}

export async function runAutomationPass(o: PassOptions): Promise<PassReport> {
  const { store, chain } = o;
  const { config, publicClient, walletClient } = chain;
  const report: PassReport = { chain: config.chain, mode: walletClient ? 'SEND' : 'PAPER', dca: 0, rebalance: 0, booked: 0, problems: [] };
  const problem = (where: string, e: unknown) => {
    const text = `${where}: ${typeof e === 'string' ? e : message(e)}`;
    report.problems.push(text);
    o.onAlert?.(text);
  };

  if (config.dca) {
    try {
      const { keeper } = await dcaKeeper({ ...o, assetAllowed: () => false, onAlert: (a) => problem(`dca ${a.jobId.slice(0, 10)} ${a.kind}`, a.detail) });
      for (const job of await keeper.tick()) {
        report.dca++;
        await store.update(job.id, { state: job.state, detail: job.stateDetail, active: !TERMINAL_STATES.includes(job.state) });
      }
    } catch (e) {
      problem('dca', e);
    }
  }

  // Booked before rebalancing: a position whose last run is not in the ledger yet is not touched again.
  const unbooked = new Set<string>();
  for (const plan of await store.bookable(config.chain)) {
    if (Date.now() > o.deadlineMs) break;
    try {
      const r = await bookPlan(o, plan);
      report.booked += r.booked;
      if (r.waiting) unbooked.add(plan.id);
    } catch (e) {
      unbooked.add(plan.id);
      problem(`booking ${plan.id.slice(0, 10)}`, e);
    }
  }

  if (config.rebalance) {
    const plans = (await store.active(config.chain, 'REBALANCE', { dueOnly: true })) as RebalancePlanRow[];
    if (plans.length) {
      try {
        const { swapRouter } = await readExecutor(publicClient, config.chain, config.rebalance);
        const routes = chain.routesFor(swapRouter);
        if (!routes) throw new Error(`No route search for the swap contract ${swapRouter}.`);
        for (const plan of plans) {
          if (Date.now() > o.deadlineMs) break;
          report.rebalance++;
          if (unbooked.has(plan.id)) {
            await store.update(plan.id, { state: 'BOOKING', detail: 'the last run is being recorded', active: true, waitSeconds: 60 });
            continue;
          }
          // Read again: the owner may have stopped it since the list was made.
          if (await store.isStopped(plan.id)) continue;
          try {
            if ((await hasOpenRebalance(o.admin, plan.userId, plan.bagId)) || (await findActiveRedeemIntentForBag(o.admin, plan.userId, plan.bagId))) {
              await store.update(plan.id, { state: 'BUSY', detail: 'a sale or rebalance of this position is in progress', active: true, waitSeconds: 600 });
              continue;
            }
            const mismatch = await positionMismatch(o, plan);
            if (mismatch) {
              await store.update(plan.id, { ...mismatch, active: true, waitSeconds: 900 });
              continue;
            }
            const step = await stepRebalance(plan.authorization, plan.signature, { chainId: plan.chainId, executor: plan.executor }, {
              publicClient, walletClient, routes, nativeUsd: chain.nativeUsd, maxRunCostWei: chain.maxRunCostWei,
              onSent: async (hash, run) => {
                await store.addTx(plan.id, 'sent', hash);
                await recordSentRebalance(o.admin, plan, hash, run);
              },
            });
            await store.update(plan.id, { state: step.state, detail: step.detail, active: !REBALANCE_TERMINAL.includes(step.state), waitSeconds: step.waitSeconds });
          } catch (e) {
            await store.update(plan.id, { state: 'RPC_ERROR', detail: e instanceof KeeperRpcError ? e.operation : null, active: true, waitSeconds: 300 });
            problem(`rebalance ${plan.id.slice(0, 10)}`, e);
          }
        }
      } catch (e) {
        problem('rebalance', e);
      }
    }
  }
  return report;
}

/**
 * The executor counts wallet balances above the signed reserves (what the wallet held besides this position on signing
 * day). When they are not this position, because other tokens arrived or some of it left (sent away, or earning in
 * Aave), a run would trade on a wrong picture, so the plan waits.
 */
export async function positionMismatch(o: Pick<PassOptions, 'admin' | 'chain'>, plan: RebalancePlanRow): Promise<{ state: 'EXTRA_TOKENS' | 'MISSING_TOKENS'; detail: string } | null> {
  const { assets, owner } = plan.authorization;
  const [tracked, balances] = await Promise.all([trackedHoldings(o.admin, plan.userId, plan.bagId, plan.chain), walletBalances(o.chain, owner, assets.map((a) => a.asset))]);
  for (const [i, a] of assets.entries()) {
    const held = tracked.get(a.asset.toLowerCase()) ?? BigInt(0);
    const tolerance = held / BigInt(1000);
    if (balances[i] > a.reserveRaw + held + tolerance) return { state: 'EXTRA_TOKENS', detail: `the wallet holds ${a.symbol} that is not part of this Bag` };
    if (balances[i] + tolerance < a.reserveRaw + held) return { state: 'MISSING_TOKENS', detail: `part of this position's ${a.symbol} is not in the wallet` };
  }
  return null;
}

/** Books every run of a plan that is deep enough. `waiting`: some run is known but not booked yet. */
async function bookPlan(o: PassOptions, plan: Plan): Promise<{ booked: number; waiting: boolean }> {
  const pc = o.chain.publicClient;
  const hashes = plan.kind === 'DCA' ? await dcaHashes(o.store, plan) : await rebalanceHashes(pc, plan);
  const todo = hashes.filter((h) => !plan.booked.includes(h));
  if (!todo.length) return { booked: 0, waiting: false };
  const head = await pc.getBlockNumber({ cacheTime: 0 });
  let booked = 0;
  let waiting = false;
  for (const hash of todo) {
    const receipt = await pc.getTransactionReceipt({ hash }).catch((e) => {
      if ((e as Error)?.name === 'TransactionReceiptNotFoundError') return null;
      throw e;
    });
    if (!receipt) {
      if (plan.kind === 'REBALANCE') {
        // In flight, or never mined: the plan waits for the first and gives up on the second after an hour.
        const inFlight = await pc.getTransaction({ hash }).then(() => true, () => false);
        if (!inFlight && (await closeLostRebalance(o.admin, plan, hash, false))) await o.store.dropSent(plan.id, hash);
        else waiting = true;
      }
      continue;
    }
    if (head - receipt.blockNumber < (o.bookingDepth ?? BigInt(64))) {
      waiting = true;
      continue;
    }
    const outcome: BookOutcome = plan.kind === 'DCA' ? await bookDcaRun(o.admin, plan, receipt, o.chain.config.stable) : await bookRebalanceRun(o.admin, plan, receipt);
    if (plan.kind === 'REBALANCE' && outcome === 'NOT_A_RUN') {
      await closeLostRebalance(o.admin, plan, hash, true);
      await o.store.dropSent(plan.id, hash);
      continue;
    }
    if (outcome === 'NOT_BOOKABLE') o.onAlert?.(`${hash} ran but could not be booked`);
    await o.store.addTx(plan.id, 'booked', hash);
    if (outcome === 'BOOKED') booked++;
  }
  return { booked, waiting };
}

async function dcaHashes(store: AutomationStore, plan: DcaPlan): Promise<Hex[]> {
  const job = await new PostgresKeeperStore(store.pool, plan.chainId).get(plan.id);
  return (job?.confirmed ?? []).filter((c) => !c.reorged).map((c) => c.hash.toLowerCase() as Hex);
}

/** Runs the bot recorded, plus (only when the executor counts more) runs found in the logs: the owner's own, or one lost in a crash. */
async function rebalanceHashes(pc: PublicClient<Transport, Chain | undefined>, plan: RebalancePlanRow): Promise<Hex[]> {
  const known = [...new Set([...plan.sent, ...plan.booked])];
  const st = await rebalanceState(pc, plan.authorization, { chainId: plan.chainId, executor: plan.executor });
  if (st.runs <= known.length) return known;
  const logs = await pc.getContractEvents({
    address: plan.executor, abi: REBALANCE_EXECUTOR_ABI, eventName: 'Rebalanced', args: { owner: plan.authorization.owner, authorizationId: plan.id }, fromBlock: plan.fromBlock, toBlock: 'latest',
  });
  return [...new Set([...known, ...logs.map((l) => l.transactionHash.toLowerCase() as Hex)])];
}
