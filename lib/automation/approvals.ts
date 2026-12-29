import { erc20Abi, formatUnits, isAddressEqual, type Hex } from 'viem';
import { yieldConfig } from '@/lib/yield/automation';
import type { AutomationChain } from './chain';
import type { AutomationStore, DcaPlan, Plan } from './store';

// Ending a plan and taking back its token approvals are two different things: the contract's `revoke` ends the
// signature, the approval stays in the token until its owner lowers it. This says what is still approved after a plan
// ended, read from the chain, so the app can offer to take it back and can tell when it is done.

export interface LeftoverApproval {
  token: Hex;
  symbol: string;
  spender: Hex;
  /** What the contract may still take, in whole tokens. */
  left: string;
  /** What to approve instead: 0, or what the owner's other running plans still need. */
  keepRaw: bigint;
  keep: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Approvals beyond what running plans need. Empty while `plan` runs. Null when the chain could not be read. */
export async function leftoverApprovals(
  store: AutomationStore,
  chain: AutomationChain,
  plan: Plan,
  spentOf: (plan: DcaPlan) => Promise<bigint>
): Promise<LeftoverApproval[] | null> {
  if (plan.active) return [];
  const { owner } = plan.authorization;
  const running = (await store.forUser(plan.userId)).filter((p) => p.active && p.id !== plan.id && p.chainId === plan.chainId && same(p.authorization.owner, owner));
  const { stable, chain: name } = chain.config;
  const checks: { token: Hex; symbol: string; decimals: number; spender: Hex; keepRaw: bigint }[] = [];

  if (plan.kind === 'DCA') {
    const buying = running.filter((p): p is DcaPlan => p.kind === 'DCA');
    let keepRaw = BigInt(0);
    for (const p of buying) if (same(p.executor, plan.executor) && same(p.authorization.inputToken, plan.authorization.inputToken)) keepRaw += p.authorization.schedule.totalBudget - (await spentOf(p));
    checks.push({ token: plan.authorization.inputToken, symbol: stable.symbol, decimals: stable.decimals, spender: plan.executor, keepRaw });
    // Shares of the lending vault, when purchases could be funded from it.
    const y = yieldConfig(name, stable.address);
    if (y && buying.length === 0) checks.push({ token: y.vault.address, symbol: `${y.vault.name} share`, decimals: y.vault.shareDecimals, spender: y.topUp, keepRaw: BigInt(0) });
  } else {
    // What another rebalancing plan needs depends on prices, so a token it uses is left as it is.
    const used = running.filter((p) => p.kind === 'REBALANCE' && same(p.executor, plan.executor)).flatMap((p) => (p.kind === 'REBALANCE' ? p.authorization.assets : []));
    for (const a of plan.authorization.assets) {
      if (!used.some((u) => isAddressEqual(u.asset, a.asset))) checks.push({ token: a.asset, symbol: a.symbol, decimals: a.decimals, spender: plan.executor, keepRaw: BigInt(0) });
    }
  }

  try {
    const now = await Promise.all(checks.map((c) => chain.publicClient.readContract({ address: c.token, abi: erc20Abi, functionName: 'allowance', args: [owner, c.spender] })));
    return checks.flatMap(({ decimals, ...c }, i) => (now[i] > c.keepRaw ? [{ ...c, left: formatUnits(now[i], decimals), keep: formatUnits(c.keepRaw, decimals) }] : []));
  } catch {
    return null;
  }
}
