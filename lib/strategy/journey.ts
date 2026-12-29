import type { CarrierId } from '@/lib/bridge-router/types';
import type { AppNetwork } from '@/lib/config/networks';

// -----------------------------------------------------------------------------
// Octopus across networks: the user pays on one network and each branch of the strategy lives on its own. Moving money
// between networks cannot be one transaction, so a branch is a small journey of steps, and this file is its record.
//
// The rule that makes every step resumable: `money`, `transfer` and `position` say where the branch's money is, and at
// any moment exactly one of them does. The next step follows from that and from what the user wants (`goal`), never
// from a stored "step number". Money is always in the user's own name: in their wallet on some network, on its way to
// it, or in a position they hold.
//
// Pure: no chain, no storage, no wallet.
// -----------------------------------------------------------------------------

/** The network's dollar (USDC, or USDG on Robinhood Chain), ETH, or XLM, which strategies on Stellar are paid in. */
export type Asset = 'stable' | 'eth' | 'xlm';

export interface Money {
  network: AppNetwork;
  asset: Asset;
  amount: bigint;
}

export interface Transfer {
  carrier: CarrierId;
  bridge: string;
  from: AppNetwork;
  to: AppNetwork;
  sourceTxHash: string;
  sent: Money;
  startedAt: number;
  /** The money is there but someone still has to send one transaction to hand it over. */
  needsClaim: boolean;
}

/** INVEST: get it to the branch's network and open. RETURN: bring it to `returnTo`. KEEP: leave it where it is. */
export type Goal = 'INVEST' | 'RETURN' | 'KEEP';

/** `units`: what this branch added to each arm. Only on Stellar, where a strategy has one position per wallet. */
export interface PositionRef {
  id: string;
  units: bigint[] | null;
}

export interface Branch {
  network: AppNetwork;
  shareBps: number;
  /** A ready-made mix (EVM) or a published strategy (Stellar). */
  strategy: { id: string; name: string };
  goal: Goal;
  money: Money | null;
  transfer: Transfer | null;
  /** The open position on the branch's network. */
  position: PositionRef | null;
  /** The most a transfer may lose before the user is asked again. */
  maxCostBps: number;
  /** Every confirmed transaction, oldest first. */
  log: { text: string; network: AppNetwork; hash: string }[];
}

export interface Journey {
  id: string;
  createdAt: number;
  /** Where the user paid. */
  from: AppNetwork;
  paid: Money;
  /** Where the money goes when it is taken back. */
  returnTo: AppNetwork;
  /** The user's address on each side. A Stellar branch needs both. */
  owner: { evm: string | null; stellar: string | null };
  branches: Branch[];
}

export type Step =
  | { kind: 'SEND'; from: AppNetwork; to: AppNetwork; money: Money }
  | { kind: 'WAIT'; transfer: Transfer }
  | { kind: 'CLAIM'; transfer: Transfer }
  | { kind: 'SWAP'; network: AppNetwork; money: Money; to: Asset }
  | { kind: 'OPEN'; network: AppNetwork; money: Money }
  | { kind: 'CLOSE'; network: AppNetwork; position: PositionRef }
  | { kind: 'NONE' };

const NONE: Step = { kind: 'NONE' };

export function nextStep(j: Journey, b: Branch): Step {
  if (b.transfer) return b.transfer.needsClaim ? { kind: 'CLAIM', transfer: b.transfer } : { kind: 'WAIT', transfer: b.transfer };
  if (b.goal === 'KEEP') return NONE;
  if (b.position !== null) return b.goal === 'RETURN' ? { kind: 'CLOSE', network: b.network, position: b.position } : NONE;
  if (!b.money || b.money.amount <= BigInt(0)) return NONE;
  const target = b.goal === 'INVEST' ? b.network : j.returnTo;
  // Strategies on Stellar take XLM, bridges take the dollar.
  if (b.money.network === 'stellar') {
    const wanted: Asset = target === 'stellar' && b.goal === 'INVEST' ? 'xlm' : 'stable';
    if (b.money.asset !== wanted && !(target === 'stellar' && b.goal === 'RETURN')) return { kind: 'SWAP', network: 'stellar', money: b.money, to: wanted };
  }
  if (b.money.network !== target) return { kind: 'SEND', from: b.money.network, to: target, money: b.money };
  return b.goal === 'INVEST' ? { kind: 'OPEN', network: b.network, money: b.money } : NONE;
}

export type BranchStatus = 'READY_TO_SEND' | 'MOVING' | 'NEEDS_CLAIM' | 'READY_TO_OPEN' | 'INVESTED' | 'READY_TO_CLOSE' | 'IN_WALLET' | 'EMPTY';

export function statusOf(j: Journey, b: Branch): BranchStatus {
  switch (nextStep(j, b).kind) {
    case 'SEND': return 'READY_TO_SEND';
    case 'WAIT': return 'MOVING';
    case 'CLAIM': return 'NEEDS_CLAIM';
    case 'SWAP': case 'OPEN': return b.goal === 'INVEST' ? 'READY_TO_OPEN' : 'READY_TO_SEND';
    case 'CLOSE': return 'READY_TO_CLOSE';
    default: return b.position !== null ? 'INVESTED' : b.money && b.money.amount > BigInt(0) ? 'IN_WALLET' : 'EMPTY';
  }
}

export type Event =
  | { kind: 'SENT'; transfer: Transfer; hash: string }
  | { kind: 'CLAIMABLE' }
  | { kind: 'ARRIVED'; money: Money; hash: string | null }
  | { kind: 'REFUNDED'; hash: string | null }
  | { kind: 'REVERTED' }
  | { kind: 'SWAPPED'; money: Money; hash: string }
  | { kind: 'OPENED'; position: PositionRef; hash: string }
  | { kind: 'CLOSED'; money: Money; hash: string }
  | { kind: 'GOAL'; goal: Goal }
  | { kind: 'ACCEPT_COST'; maxCostBps: number };

export class JourneyError extends Error {}

/** The branch after something confirmed. An event that does not fit where the money is throws instead of losing track of it. */
export function advance(b: Branch, e: Event): Branch {
  const log = (text: string, network: AppNetwork, hash: string | null) => (hash ? [...b.log, { text, network, hash }] : b.log);
  const need = <T>(value: T | null, what: string): T => {
    if (value === null) throw new JourneyError(`This part of the strategy has no ${what}.`);
    return value;
  };
  switch (e.kind) {
    case 'SENT': {
      const money = need(b.money, 'money to send');
      if (money.network !== e.transfer.from) throw new JourneyError('The money is on another network.');
      return { ...b, money: null, transfer: e.transfer, log: log(`Sent with ${e.transfer.bridge}`, e.transfer.from, e.hash) };
    }
    case 'CLAIMABLE':
      return { ...b, transfer: { ...need(b.transfer, 'transfer'), needsClaim: true } };
    case 'ARRIVED': {
      const t = need(b.transfer, 'transfer');
      if (e.money.network !== t.to) throw new JourneyError('The money arrived on another network than expected.');
      return { ...b, transfer: null, money: e.money, log: log('Arrived', t.to, e.hash) };
    }
    case 'REFUNDED': {
      const t = need(b.transfer, 'transfer');
      // Trying the same transfer again by itself would loop; the user decides.
      return { ...b, transfer: null, money: t.sent, goal: 'KEEP', log: log('Sent back', t.from, e.hash) };
    }
    case 'REVERTED': {
      // The sending transaction failed, so nothing ever left.
      const t = need(b.transfer, 'transfer');
      return { ...b, transfer: null, money: t.sent, log: b.log.filter((l) => l.hash !== t.sourceTxHash) };
    }
    case 'SWAPPED': {
      const money = need(b.money, 'money to swap');
      if (money.network !== e.money.network) throw new JourneyError('The money is on another network.');
      return { ...b, money: e.money, log: log('Swapped', money.network, e.hash) };
    }
    case 'OPENED':
      need(b.money, 'money to invest');
      return { ...b, money: null, position: e.position, log: log('Invested', b.network, e.hash) };
    case 'CLOSED':
      need(b.position, 'position');
      return { ...b, position: null, money: e.money, log: log('Taken back', b.network, e.hash) };
    case 'GOAL':
      return { ...b, goal: e.goal };
    case 'ACCEPT_COST':
      return { ...b, maxCostBps: e.maxCostBps };
  }
}

/** What moving `amount` costs, set against what it is worth sending. */
export interface TransferCost {
  costBps: number;
  signatures: number;
  seconds: number;
}

/** A transfer that takes a tenth of the money or more is not worth it; the user can still insist. */
export const MAX_TRANSFER_COST_BPS = 1000;

export type BranchPlan = { network: AppNetwork; included: true; transfer: TransferCost | null } | { network: AppNetwork; included: false; reason: 'NO_ROUTE' | 'TOO_EXPENSIVE'; transfer: TransferCost | null };

/** Whether a branch is worth opening. `cost` is null when no bridge connects the two networks at this amount. */
export function judgeBranch(from: AppNetwork, network: AppNetwork, cost: TransferCost | null, insist = false): BranchPlan {
  if (network === from) return { network, included: true, transfer: null };
  if (!cost) return { network, included: false, reason: 'NO_ROUTE', transfer: null };
  if (cost.costBps >= MAX_TRANSFER_COST_BPS && !insist) return { network, included: false, reason: 'TOO_EXPENSIVE', transfer: cost };
  return { network, included: true, transfer: cost };
}

/** The shares of the branches that stay, scaled back to 100%. */
export function reshare(branches: readonly { network: AppNetwork; shareBps: number }[], plans: readonly BranchPlan[]): { network: AppNetwork; shareBps: number }[] {
  const kept = branches.filter((b) => b.shareBps > 0 && plans.find((p) => p.network === b.network)?.included);
  const total = kept.reduce((s, b) => s + b.shareBps, 0);
  if (total === 0) return [];
  const out = kept.map((b) => ({ network: b.network, shareBps: Math.floor((b.shareBps * 10_000) / total) }));
  out[0].shareBps += 10_000 - out.reduce((s, b) => s + b.shareBps, 0);
  return out;
}
