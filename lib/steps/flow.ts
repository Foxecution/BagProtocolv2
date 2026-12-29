import { isAddress, zeroAddress, type Hex } from 'viem';
import { aaveReserve } from '../lending/aave-markets';
import { YIELD_VAULTS } from '../config/yield-vaults';
import { COMPOSER_VENUES } from '../bag-composer/config';
import { StepsError, type Asset, type Money, type NetworkId, type Step, type Transfer } from './types';

// -----------------------------------------------------------------------------
// A chain of steps over one or more networks, and the record that makes it resumable.
//
// Steps on one network run as one transaction (plan.ts). A bridge cannot be part of it, so a chain is cut into
// stages there: run, send, wait, run. Between stages the money is at the user's own address or on its way to it. The
// record says which (`money` or `transfer`, never both) and which step is next, so any stop can be picked up later,
// or the rest dropped with the money where it is.
//
// Pure: no chain, no storage, no wallet.
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
export const MAX_STEPS = 10;

export type LocalStep = Exclude<Step, { kind: 'BRIDGE' }>;
type EvmId = Exclude<NetworkId, 'stellar'>;
const isEvm = (id: NetworkId): id is EvmId => id !== 'stellar';
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const shareOf = (s: Step) => ('shareBps' in s && s.shareBps !== undefined ? s.shareBps : 10_000);

/** The token `asset` is on a network. */
export function tokenOf(network: NetworkId, asset: Asset): string {
  if (!isEvm(network)) return 'stable';
  return asset === 'eth' ? zeroAddress : COMPOSER_VENUES[network].stable;
}

/** ETH and WETH are the same money here: the contract wraps on the way in and unwraps what is left. */
export const unwrapped = (network: NetworkId, token: string): string => (isEvm(network) && same(token, COMPOSER_VENUES[network].weth) ? zeroAddress : token);

/** What a bridge can take, or null. */
export function assetOf(money: Pick<Money, 'network' | 'token'>): Asset | null {
  if (!isEvm(money.network)) return 'stable';
  const token = unwrapped(money.network, money.token);
  return token === zeroAddress ? 'eth' : same(token, COMPOSER_VENUES[money.network].stable) ? 'stable' : null;
}

/** Refuses a chain that cannot work, before anything is signed: `index` tells the screen which step. */
export class StepError extends StepsError {
  constructor(readonly index: number, message: string) {
    super(message);
  }
}

/** Walks the chain on paper. Returns the money token and network at the end, null when the last step spends everything. */
export function checkFlow(from: Money, steps: readonly Step[]): { network: NetworkId; token: string } | null {
  if (from.amount <= ZERO) throw new StepsError('Enter an amount above zero.');
  if (steps.length === 0) throw new StepsError('Add at least one step.');
  if (steps.length > MAX_STEPS) throw new StepsError(`A chain has at most ${MAX_STEPS} steps.`);
  let at: { network: NetworkId; token: string } | null = { network: from.network, token: unwrapped(from.network, from.token) };
  steps.forEach((s, i) => {
    const fail = (message: string): never => { throw new StepError(i, message); };
    if (!at) return fail('The step before it spends everything, so nothing is left for this one.');
    const share = shareOf(s);
    if (!Number.isInteger(share) || share <= 0 || share > 10_000) return fail('Choose a share between 0 and 100%.');
    if (s.kind === 'BRIDGE') {
      if (s.to === at.network) return fail('The money is already on that network.');
      if (s.to === 'stellar' && s.asset === 'eth') return fail('There is no ETH on Stellar.');
      if (i === 0 && at.token !== from.token && at.token === zeroAddress) return fail('This is WETH, and bridges take ETH. Unwrap it first.');
      if (!assetOf(at)) return fail('Only ETH and the stablecoin can cross. Swap first.');
      at = { network: s.to, token: tokenOf(s.to, s.asset) };
      return;
    }
    const { network, token } = at;
    if (!isEvm(network)) return fail('On Stellar a chain can only start or end for now.');
    const held = token === zeroAddress ? COMPOSER_VENUES[network].weth : token;
    switch (s.kind) {
      case 'SWAP':
        if (!isAddress(s.token)) return fail('Choose a token.');
        at = { network, token: unwrapped(network, s.token) };
        return;
      case 'BUY':
        if (s.tokens.length === 0 || s.tokens.some((t) => !isAddress(t.address) || same(t.address, zeroAddress) || !Number.isInteger(t.weightBps) || t.weightBps <= 0)) return fail('Choose the tokens of the basket.');
        if (s.tokens.reduce((sum, t) => sum + t.weightBps, 0) !== 10_000) return fail('The basket has to add up to 100%.');
        break;
      case 'LEND':
        if (!aaveReserve(network, held)) return fail('Aave does not take this token here.');
        break;
      case 'VAULT': {
        const vault = YIELD_VAULTS.find((v) => v.chain === network && same(v.address, s.vault));
        if (!vault) return fail('This is not one of the listed vaults.');
        if (!same(vault.asset.address, held)) return fail(`This vault takes ${vault.asset.symbol}. Swap first.`);
        break;
      }
    }
    if (share === 10_000) at = null;
  });
  return at;
}

export interface FlowRecord {
  id: string;
  createdAt: number;
  from: Money;
  steps: Step[];
  /** The first step that has not happened. */
  next: number;
  money: Money | null;
  transfer: Transfer | null;
  /** Set when a transfer came back or the user stopped: nothing more is suggested until they continue. */
  paused: boolean;
  /** Every confirmed transaction, oldest first. */
  log: { text: string; network: NetworkId; hash: string }[];
}

export function startFlow(id: string, createdAt: number, from: Money, steps: Step[]): FlowRecord {
  checkFlow(from, steps);
  return { id, createdAt, from, steps, next: 0, money: from, transfer: null, paused: false, log: [] };
}

export type Action =
  /** Steps `next`..`until` (exclusive), in one transaction. */
  | { kind: 'RUN'; network: EvmId; money: Money; steps: LocalStep[]; until: number }
  | { kind: 'SEND'; money: Money; from: Asset; to: NetworkId; asset: Asset }
  | { kind: 'WAIT'; transfer: Transfer }
  | { kind: 'DONE' };

export function nextAction(f: FlowRecord): Action {
  if (f.transfer) return { kind: 'WAIT', transfer: f.transfer };
  if (f.paused || !f.money || f.money.amount <= ZERO || f.next >= f.steps.length) return { kind: 'DONE' };
  const money = f.money;
  const step = f.steps[f.next];
  if (step.kind === 'BRIDGE') return { kind: 'SEND', money, from: assetOf(money)!, to: step.to, asset: step.asset };
  if (!isEvm(money.network)) return { kind: 'DONE' };
  const bridge = f.steps.findIndex((s, i) => i > f.next && s.kind === 'BRIDGE');
  const until = bridge < 0 ? f.steps.length : bridge;
  const steps = f.steps.slice(f.next, until) as LocalStep[];
  // A bridge may deliver the other asset than the one asked for; the steps were chosen for the one asked for.
  const crossed = f.steps[f.next - 1];
  if (crossed?.kind === 'BRIDGE' && assetOf(money) !== crossed.asset) {
    steps.unshift({ kind: 'SWAP', token: tokenOf(money.network, crossed.asset) as Hex, symbol: crossed.asset === 'eth' ? 'ETH' : 'stablecoin' });
  }
  return { kind: 'RUN', network: money.network, money, steps, until };
}

export type Event =
  /** `left`: what the steps did not spend, from the receipt. */
  | { kind: 'RAN'; until: number; left: Money | null; hash: string }
  | { kind: 'SENT'; transfer: Transfer }
  | { kind: 'ARRIVED'; money: Money; hash: string | null }
  | { kind: 'REFUNDED'; hash: string | null }
  | { kind: 'STOP' }
  | { kind: 'CONTINUE' };

/** The record after something confirmed. An event that does not fit where the money is throws instead of losing track of it. */
export function advance(f: FlowRecord, e: Event): FlowRecord {
  const log = (text: string, network: NetworkId, hash: string | null) => (hash ? [...f.log, { text, network, hash }] : f.log);
  switch (e.kind) {
    case 'RAN':
      if (!f.money || f.transfer || e.until <= f.next || e.until > f.steps.length) throw new StepsError('These steps do not follow from where the money is.');
      if (e.left && e.left.network !== f.money.network) throw new StepsError('The money is on another network.');
      return { ...f, next: e.until, money: e.left && e.left.amount > ZERO ? e.left : null, log: log('Steps done', f.money.network, e.hash) };
    case 'SENT':
      if (!f.money || f.transfer || f.money.network !== e.transfer.from || f.steps[f.next]?.kind !== 'BRIDGE') throw new StepsError('There is no money to send there.');
      return { ...f, money: null, transfer: e.transfer, log: log(`Sent with ${e.transfer.bridge}`, e.transfer.from, e.transfer.sourceTxHash) };
    case 'ARRIVED': {
      if (!f.transfer || e.money.network !== f.transfer.to) throw new StepsError('Nothing was on its way there.');
      return { ...f, transfer: null, money: e.money, next: f.next + 1, log: log('Arrived', e.money.network, e.hash) };
    }
    case 'REFUNDED':
      if (!f.transfer) throw new StepsError('Nothing was on its way.');
      // Sending it again by itself could loop; the user decides.
      return { ...f, transfer: null, money: f.transfer.sent, paused: true, log: log('Sent back', f.transfer.from, e.hash) };
    case 'STOP':
      return { ...f, paused: true };
    case 'CONTINUE':
      return { ...f, paused: false };
  }
}

const amounts = new Set(['amount']);
/** For the browser's storage: amounts as text, and back. */
export const saveFlow = (f: FlowRecord): string => JSON.stringify(f, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
export const loadFlow = (text: string): FlowRecord => JSON.parse(text, (k, v) => (amounts.has(k) && typeof v === 'string' ? BigInt(v) : v));
