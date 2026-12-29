import { erc20Abi, formatUnits, type Hex } from 'viem';
import { DCA_EXECUTOR_ABI } from '@/packages/bag-sdk/src/dca';
import { REBALANCE_EXECUTOR_ABI } from '@/packages/bag-sdk/src/rebalance';
import { planView } from './service';
import type { AutomationChain } from './chain';
import type { AutomationStore, Plan } from './store';

// Every automatic plan of one person, on all EVM networks, for the Portfolio page. Reads only.

/** What the plan's contract may still take of one token. Plans on one network that spend the same token share it. */
export interface PlanApproval {
  symbol: string;
  /** Null: could not be read. */
  amount: string | null;
}

export type PortfolioPlan = Awaited<ReturnType<typeof planView>> & {
  chain: string;
  bagId: string;
  bagName: string;
  /** Unix seconds; null before the first run, undefined when it could not be read. */
  lastRunAt: number | null | undefined;
  allowances: PlanApproval[];
};

export interface PortfolioPlans {
  plans: PortfolioPlan[];
  /** Networks whose plans could not be read. */
  unavailable: string[];
}

async function onChain(chain: AutomationChain, plan: Plan): Promise<Pick<PortfolioPlan, 'lastRunAt' | 'allowances'>> {
  const { publicClient, config } = chain;
  const { owner } = plan.authorization;
  const tokens: { address: Hex; symbol: string; decimals: number }[] =
    plan.kind === 'DCA' ? [config.stable] : plan.authorization.assets.map((a) => ({ address: a.asset, symbol: a.symbol, decimals: a.decimals }));
  const [lastRunAt, allowances] = await Promise.all([
    publicClient
      .readContract({ address: plan.executor, abi: plan.kind === 'DCA' ? DCA_EXECUTOR_ABI : REBALANCE_EXECUTOR_ABI, functionName: 'getState', args: [owner, plan.id] } as never)
      .then((s) => Number((s as { lastRunAt: bigint }).lastRunAt) || null, () => undefined),
    Promise.all(
      tokens.map(async (t) => ({
        symbol: t.symbol,
        amount: await publicClient.readContract({ address: t.address, abi: erc20Abi, functionName: 'allowance', args: [owner, plan.executor] }).then((v) => formatUnits(v, t.decimals), () => null),
      })),
    ),
  ]);
  return { lastRunAt, allowances };
}

/**
 * An ended plan stays in sight while its signature still works, or while a token approval is left over from it. Several
 * ended plans share one approval, so only the newest of them (`rows` is newest first) brings it up.
 */
function openMatters(rows: PortfolioPlan[]): PortfolioPlan[] {
  const seen = new Set<string>();
  return rows.filter((p) => {
    if (p.active) return true;
    // Null: the approvals could not be read, so there may be some.
    const keys = p.approvals === null ? [`${p.chain}:${p.executor}`] : p.approvals.map((a) => `${p.chain}:${a.spender}:${a.token}`);
    const fresh = keys.map((k) => k.toLowerCase()).filter((k) => !seen.has(k));
    fresh.forEach((k) => seen.add(k));
    // `revoked` null on a stopped plan: it could not be read, so it may still be valid.
    return fresh.length > 0 || (p.state === 'STOPPED' && p.revoked !== true);
  });
}

/** Plans that run, and ended ones that can still reach money, so that nothing with access to it is hidden. */
export async function portfolioPlans(
  d: { store: AutomationStore; chainOf: (chain: string) => AutomationChain | null; bagNames: (ids: string[]) => Promise<ReadonlyMap<string, string>> },
  userId: string,
): Promise<PortfolioPlans> {
  const plans = await d.store.forUser(userId);
  const names = plans.length > 0 ? await d.bagNames([...new Set(plans.map((p) => p.bagId))]) : new Map<string, string>();
  const unavailable = new Set<string>();
  const rows = await Promise.all(
    plans.map(async (plan): Promise<PortfolioPlan | null> => {
      try {
        const chain = d.chainOf(plan.chain);
        if (!chain) throw new Error('not configured');
        const view = await planView({ store: d.store, chain }, plan);
        const done = !plan.active && view.approvals?.length === 0 && (plan.state !== 'STOPPED' || view.revoked === true);
        if (done) return null;
        return { ...view, chain: plan.chain, bagId: plan.bagId, bagName: names.get(plan.bagId) ?? 'Bag', ...(await onChain(chain, plan)) };
      } catch {
        unavailable.add(plan.chain);
        return null;
      }
    }),
  );
  return { plans: openMatters(rows.filter((r): r is PortfolioPlan => r !== null)), unavailable: [...unavailable] };
}
