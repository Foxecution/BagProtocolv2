import { parseEventLogs, type Hex, type Log } from 'viem';
import { splitByBps, type ComposeDeps } from '@/lib/bag-composer/compose';
import type { BagChain } from '@/lib/config/chains';
import { scaledFromSupply } from '@/lib/lending/aave-math';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { readPoolEvents } from '@/lib/lending/aave-pool';
import { BAG_STEPS_ABI } from '@/lib/steps/abi';
import type { LocalStep } from '@/lib/steps/flow';
import { planSteps } from '@/lib/steps/plan';
import type { Arm, TokenInfo, WeightedArm } from './catalog';
import { EVENTS, payToken, wethOf, type PayWith, type Position } from './ledger';
import { SLIPPAGE_BPS, StrategyError, requireRoom, type OpenPlan } from './plan';

// -----------------------------------------------------------------------------
// Opening a strategy in one transaction, for every wallet: BagSteps (contracts/steps/BagSteps.sol) buys, swaps and
// deposits, and gives everything to the user. ETH takes one confirmation, a stablecoin one more for the exact approval.
//
// The contract carries one money token at a time, so this fits when the lending arms need at most one token besides
// the payment. Anything else goes the long way (plan.ts).
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
const BPS = 10_000;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the receipt is read with. */
export interface Once {
  contract: Hex;
  owner: Hex;
  paid: bigint;
  /** Which arm each bought token belongs to, in the order the contract buys them. */
  bought: { armId: string; token: Hex }[];
}

type Lending = Exclude<Arm, { kind: 'BASKET' }>;
type Item = { arm: Arm; weightBps: number; step: LocalStep };

/** Null when the arms do not fit in one run. */
function arrange(money: Hex, arms: WeightedArm[]): { items: Item[]; steps: LocalStep[]; at: number[] } | null {
  const lending = (a: WeightedArm): a is { arm: Lending; weightBps: number } => a.arm.kind !== 'BASKET';
  const lends = arms.filter(lending);
  const direct = lends.filter((a) => same(a.arm.asset.address, money));
  const rest = lends.filter((a) => !direct.includes(a));
  if (rest.some((a) => !same(a.arm.asset.address, rest[0].arm.asset.address))) return null;
  const lend = ({ arm, weightBps }: { arm: Lending; weightBps: number }): Item => ({ arm, weightBps, step: arm.kind === 'AAVE' ? { kind: 'LEND' } : { kind: 'VAULT', vault: arm.vault } });
  const buy = arms.flatMap(({ arm, weightBps }): Item[] => (arm.kind === 'BASKET' ? [{ arm, weightBps, step: { kind: 'BUY', tokens: arm.tokens.map(({ address, symbol, weightBps: w }) => ({ address, symbol, weightBps: w })) } }] : []));
  const items = [...direct.map(lend), ...buy, ...rest.map(lend)];

  const steps: LocalStep[] = [];
  const at: number[] = [];
  let left = BPS;
  items.forEach((item, i) => {
    if (i === items.length - rest.length) steps.push({ kind: 'SWAP', token: rest[0].arm.asset.address, symbol: rest[0].arm.asset.symbol });
    at.push(steps.length);
    // A share of what the steps before left; the last one takes everything.
    const shareBps = i === items.length - 1 ? BPS : Math.round((item.weightBps * BPS) / left);
    steps.push({ ...item.step, shareBps } as LocalStep);
    left -= item.weightBps;
  });
  return { items, steps, at };
}

export async function planOpenOnce(
  deps: ComposeDeps & { steps: Hex },
  input: { chain: BagChain; owner: Hex; pay: PayWith; amount: bigint; arms: WeightedArm[]; maxImpactBps?: number }
): Promise<(OpenPlan & { once: Once }) | null> {
  const { chain, owner, pay, amount, maxImpactBps } = input;
  const chosen = input.arms.filter((a) => a.weightBps > 0);
  // Wrong input is reported by the long way, in one place.
  if (amount <= ZERO || chosen.length === 0 || chosen.reduce((s, a) => s + a.weightBps, 0) !== BPS) return null;
  const token = payToken(chain, pay);
  const plan = arrange(pay === 'NATIVE' ? wethOf(chain) : token.address, chosen);
  if (!plan) return null;
  const { calls, gains, impactBps } = await planSteps(deps, { owner, money: { network: chain, token: token.address, amount }, steps: plan.steps, slippageBps: SLIPPAGE_BPS, maxImpactBps });

  const armPay = splitByBps(amount, chosen.map((a) => a.weightBps));
  const arms = await Promise.all(chosen.map(async ({ arm }, i) => {
    const mine = gains.filter((g) => g.step === plan.at[plan.items.findIndex((x) => x.arm === arm)]);
    if (arm.kind === 'AAVE') await requireRoom(deps.client, chain, arm, mine[0].expected);
    const expected = arm.kind === 'BASKET' ? mine.map((g, j) => ({ token: arm.tokens[j] as TokenInfo, amount: g.expected })) : [{ token: arm.asset, amount: mine[0].expected }];
    return { armId: arm.id, pay: armPay[i], expected };
  }));
  return {
    calls: calls.map((c) => ({ ...c, label: same(c.to, deps.steps) ? 'Invest in everything at once' : `Allow exactly this amount of ${token.symbol}` })),
    flow: { owner, split: {}, kept: [] },
    arms, impactBps,
    slippageBps: SLIPPAGE_BPS,
    once: { contract: deps.steps, owner, paid: amount, bought: plan.items.flatMap(({ arm }) => (arm.kind === 'BASKET' ? arm.tokens.map((t) => ({ armId: arm.id, token: t.address })) : [])) },
  };
}

/** The position after the run confirmed. Any other receipt, such as the approval's, changes nothing. */
export function applyOnce(before: Position, once: Once, receipt: { transactionHash: Hex; logs: Log[] }): Position {
  if (before.txs.some((h) => same(h, receipt.transactionHash))) return before;
  const events = parseEventLogs({ abi: BAG_STEPS_ABI, logs: receipt.logs.filter((l) => same(l.address, once.contract)) }).filter((e) => same(e.args.user, once.owner));
  if (events.length === 0) return before;
  const p: Position = { ...before, txs: [...before.txs, receipt.transactionHash], arms: before.arms.map((a) => ({ ...a, tokens: { ...a.tokens } })) };

  const bought = events.filter((e) => e.eventName === 'Bought');
  if (bought.length !== once.bought.length) throw new StrategyError('The purchase went through, but its receipt could not be read. Everything is in your wallet.');
  bought.forEach((e, i) => {
    const arm = p.arms.find((a) => a.arm.id === once.bought[i].armId)!;
    const token = e.args.token.toLowerCase();
    arm.tokens[token] = (arm.tokens[token] ?? ZERO) + e.args.amount;
  });
  for (const a of p.arms) {
    const arm = a.arm;
    if (arm.kind === 'VAULT') {
      for (const e of parseEventLogs({ abi: EVENTS, eventName: 'Deposit', logs: receipt.logs.filter((l) => same(l.address, arm.vault)) })) if (same(e.args.owner, once.owner)) a.units += e.args.shares;
    } else if (arm.kind === 'AAVE') {
      for (const e of readPoolEvents(aaveMarket(p.chain)!, once.owner, receipt.logs)) if (e.kind === 'SUPPLY' && same(e.asset, arm.asset.address)) a.units += scaledFromSupply(e.amountRaw, e.index);
    }
  }
  const pay = payToken(p.chain, p.pay).address;
  const returned = events.reduce((s, e) => (e.eventName === 'Returned' && same(e.args.token, pay) ? s + e.args.amount : s), ZERO);
  p.putIn = (p.putIn ?? ZERO) + once.paid - returned;
  return p;
}
