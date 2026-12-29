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

/** Plans that run, and stopped ones whose signature still works on chain, so that nothing with access to money is hidden. */
export async function portfolioPlans(
  d: { store: AutomationStore; chainOf: (chain: string) => AutomationChain | null; bagNames: (ids: string[]) => Promise<ReadonlyMap<string, string>> },
  userId: string,
): Promise<PortfolioPlans> {
  const plans = (await d.store.forUser(userId)).filter((p) => p.active || p.state === 'STOPPED');
  const names = plans.length > 0 ? await d.bagNames([...new Set(plans.map((p) => p.bagId))]) : new Map<string, string>();
  const unavailable = new Set<string>();
  const rows = await Promise.all(
    plans.map(async (plan): Promise<PortfolioPlan | null> => {
      try {
        const chain = d.chainOf(plan.chain);
        if (!chain) throw new Error('not configured');
        const view = await planView({ store: d.store, chain }, plan);
        // `revoked` null: it could not be read, so it may still be valid.
        if (!plan.active && view.revoked === true) return null;
        return { ...view, chain: plan.chain, bagId: plan.bagId, bagName: names.get(plan.bagId) ?? 'Bag', ...(await onChain(chain, plan)) };
      } catch {
        unavailable.add(plan.chain);
        return null;
      }
    }),
  );
  return { plans: rows.filter((r): r is PortfolioPlan => r !== null), unavailable: [...unavailable] };
}
