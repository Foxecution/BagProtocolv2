import type { Hex } from 'viem';
import type { ComposeDeps } from '@/lib/bag-composer/compose';
import type { BagChain } from '@/lib/config/chains';
import type { WeightedArm } from './catalog';
import { sendCalls, strategyDeps } from './client';
import { applyKept, applyReceipt, dropEmptied, isEmpty, type PayWith, type Position } from './ledger';
import { applyOnce, planOpenOnce, type Once } from './once';
import { planClose, planOpen, type OpenPlan } from './plan';
import { readHoldings } from './reads';

// Opening and closing a position with the wallet, keeping the record after every confirmed transaction. Shared by the
// one-network panels and by strategies that span networks.

const ZERO = BigInt(0);
const ANY_IMPACT = 10_000;
/** A sale of whole arms this far under the value the user saw is stopped. */
const MAX_DROP_PERCENT = 5;

/** The list of one owner's positions on one network. `set` returns false when the browser could not store it. */
export interface PositionBook {
  get(): Position[];
  set(next: Position[]): boolean;
}

export type OnStep = (label: string, index: number, total: number) => void;

export type OpeningPlan = OpenPlan & { once?: Once };

/** The way in with the fewest confirmations: one transaction when BagSteps can hold these arms. */
export async function planOpening(deps: ComposeDeps & { steps: Hex | null }, input: Parameters<typeof planOpen>[1]): Promise<OpeningPlan> {
  const { steps } = deps;
  return (steps && (await planOpenOnce({ ...deps, steps }, input))) || planOpen(deps, input);
}

export async function openPosition(input: {
  chain: BagChain; owner: Hex; pay: PayWith; amount: bigint; arms: WeightedArm[]; name: string; maxImpactBps?: number; book: PositionBook; onStep: OnStep;
}): Promise<{ hash: Hex; position: Position; saved: boolean }> {
  const { chain, owner, pay, amount, arms, name, book } = input;
  const deps = strategyDeps(chain);
  const plan = await planOpening(deps, { chain, owner, pay, amount, arms, maxImpactBps: input.maxImpactBps });
  const createdAt = Date.now();
  const id = `${createdAt}`;
  const find = () => book.get().find((p) => p.id === id);
  const put = (p: Position) => book.set([p, ...book.get().filter((x) => x.id !== id)]);
  const current = (): Position => find() ?? { id, chain, name, pay, createdAt, putIn: ZERO, takenOut: ZERO, txs: [], arms: arms.map(({ arm }) => ({ arm, units: ZERO, tokens: {} })) };
  const hash = await sendCalls(chain, owner, plan.calls, {
    onStep: input.onStep,
    onReceipt: (r) => {
      const next = plan.once ? applyOnce(current(), plan.once, r) : applyReceipt(current(), deps.composer, plan.flow, r);
      if (!isEmpty(next)) put(next);
    },
  });
  const position = applyKept(current(), plan.flow, 'OPEN');
  return { hash, position, saved: put(position) };
}

export async function closePosition(input: {
  position: Position; owner: Hex; armIds: string[]; shareBps?: number; sell?: boolean;
  /** What the screen said these arms are worth; null when it showed nothing. */
  seen: bigint | null; book: PositionBook; onStep: OnStep;
}): Promise<{ hash: Hex; back: bigint }> {
  const { position, owner, armIds, shareBps = 10_000, sell = true, seen, book } = input;
  const { chain, id } = position;
  const deps = strategyDeps(chain);
  const holdings = await readHoldings(deps.client, owner, position, book.get());
  const plan = await planClose(deps, { position, owner, holdings, armIds, shareBps, sell, maxImpactBps: ANY_IMPACT });
  // A sale is never refused for its cost, so it must not be worse than the value on screen.
  if (sell && seen !== null && shareBps === 10_000 && plan.expected * BigInt(100) < seen * BigInt(100 - MAX_DROP_PERCENT)) {
    throw new Error(`The price dropped by more than ${MAX_DROP_PERCENT}% since the value on screen. Nothing was sold. Check the new value and try again.`);
  }
  const change = (f: (p: Position) => Position) => book.set(book.get().map((p) => (p.id === id ? f(p) : p)));
  const hash = await sendCalls(chain, owner, plan.calls, { onStep: input.onStep, onReceipt: (r) => change((p) => applyReceipt(p, deps.composer, plan.flow, r)) });
  change((p) => dropEmptied(applyKept(p, plan.flow, 'CLOSE'), plan.emptied));
  const after = book.get().find((p) => p.id === id);
  return { hash, back: (after?.takenOut ?? position.takenOut) - position.takenOut };
}
