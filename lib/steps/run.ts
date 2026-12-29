import type { Hex, TransactionReceipt } from 'viem';
import type { Call, TransferStatus } from '../bridge-router/types';
import { networkName } from '../config/networks';
import { showToken } from './draft';
import { advance, nextAction, tokenOf, type FlowRecord } from './flow';
import type { PreparedStage } from './index';
import { StepsError, type Money, type NetworkId } from './types';

// Carries a chain of steps out: signs, waits, follows a bridge, goes on. The place of the money is saved the moment a
// transaction is sent, before it is confirmed, so a closed tab neither loses it nor pays twice. No wallet code here.

/** What a stage gives for what it takes, as the user saw it. */
export interface Agreed {
  paid: { token: string; raw: string };
  gets: { network: NetworkId; token: string; raw: string }[];
}

export interface SavedFlow {
  flow: FlowRecord;
  owner: Hex;
  stellar?: string;
  /** The steps' transaction, sent and not confirmed yet. */
  sent: { hash: Hex; network: Exclude<NetworkId, 'stellar'>; until: number } | null;
  /** By the first step of the stage. */
  agreed: Record<number, Agreed>;
}

export interface FlowDeps {
  prepare(saved: SavedFlow): Promise<PreparedStage | null>;
  /** The chain's record after the steps' transaction confirmed; throws when it failed. */
  ran(saved: SavedFlow, receipt: Pick<TransactionReceipt, 'logs' | 'transactionHash' | 'status'>): FlowRecord;
  paid(saved: SavedFlow, stage: Extract<PreparedStage, { kind: 'SEND' }>, hash: string): FlowRecord;
  follow(flow: FlowRecord): Promise<{ flow: FlowRecord; status: TransferStatus | null }>;
  send(call: Call): Promise<{ hash: string; mined: Promise<void> }>;
  receipt(network: Exclude<NetworkId, 'stellar'>, hash: Hex): Promise<Pick<TransactionReceipt, 'logs' | 'transactionHash' | 'status'>>;
  save(saved: SavedFlow): void;
  step(text: string): void;
  sleep(ms: number): Promise<void>;
  cancelled(): boolean;
}

/** Not a failure: the screen was closed or the wait was given up. The chain is still saved. */
export class FlowWaiting extends Error {}
/** The price is worse than the user saw. Nothing was signed; going on again accepts the new one. */
export class PriceMoved extends StepsError {}

const POLL_MS = 8_000;
const MAX_POLLS = 150;
const DRIFT_BPS = BigInt(100);
const BPS = BigInt(10_000);

export function agreedOf(stage: PreparedStage, money: { token: string; amount: bigint }): Agreed {
  const paid = { token: money.token, raw: `${money.amount}` };
  if (stage.kind === 'SEND') {
    const { to } = stage.route.legs[0];
    return { paid, gets: [{ network: to, token: tokenOf(to, stage.route.received.asset), raw: stage.route.received.amountRaw }] };
  }
  const { gains, left } = stage.plan;
  return { paid, gets: [...gains, ...(left ? [left] : [])].map((g) => ({ network: stage.network, token: g.token, raw: `${g.expected}` })) };
}

/** What the whole quote on screen promises, stage by stage. */
export function agreedFor(from: Money, stages: readonly PreparedStage[]): SavedFlow['agreed'] {
  const agreed: SavedFlow['agreed'] = {};
  let next = 0;
  let money: Pick<Money, 'token' | 'amount'> | null = from;
  for (const stage of stages) {
    if (!money) break;
    agreed[next] = agreedOf(stage, money);
    if (stage.kind === 'RUN') {
      next = stage.until;
      money = stage.plan.left && { token: stage.plan.left.token, amount: stage.plan.left.expected };
    } else {
      const { to } = stage.route.legs[0];
      next += 1;
      money = { token: tokenOf(to, stage.route.received.asset), amount: BigInt(stage.route.received.amountRaw) };
    }
  }
  return agreed;
}

/** True when `now` gives over 1% less of anything, for the same money, than `before`. */
export function worse(before: Agreed, now: Agreed): boolean {
  if (before.paid.token.toLowerCase() !== now.paid.token.toLowerCase() || before.gets.length !== now.gets.length) return true;
  return now.gets.some((g, i) => {
    const b = before.gets[i];
    if (b.token.toLowerCase() !== g.token.toLowerCase()) return true;
    return BigInt(g.raw) * BigInt(before.paid.raw) * BPS < BigInt(b.raw) * BigInt(now.paid.raw) * (BPS - DRIFT_BPS);
  });
}

const show = (a: Agreed) => a.gets.map((g) => showToken(g.network, g.token, BigInt(g.raw))).join(', ');

/** Takes a chain from wherever it is to its end. Also what "continue" does after a reload. */
export async function runFlow(deps: FlowDeps, start: SavedFlow): Promise<SavedFlow> {
  let s = start;
  let polls = 0;
  const keep = (next: SavedFlow) => {
    s = next;
    deps.save(s);
  };
  const stop = () => {
    if (deps.cancelled()) throw new FlowWaiting('Stopped.');
  };
  if (s.flow.paused) keep({ ...s, flow: advance(s.flow, { kind: 'CONTINUE' }) });

  for (;;) {
    stop();
    if (s.sent) {
      deps.step(`Waiting for ${networkName(s.sent.network)} to confirm…`);
      const receipt = await deps.receipt(s.sent.network, s.sent.hash);
      if (receipt.status !== 'success') {
        keep({ ...s, sent: null });
        throw new StepsError('The transaction failed on chain. Nothing in it took effect, and your money is still in your wallet.');
      }
      keep({ ...s, flow: deps.ran(s, receipt), sent: null });
      continue;
    }

    const action = nextAction(s.flow);
    if (action.kind === 'DONE') return s;

    if (action.kind === 'WAIT') {
      const { to } = action.transfer;
      deps.step(`On the way to ${networkName(to)}. You can close this and come back later.`);
      if (polls++ >= MAX_POLLS) throw new FlowWaiting('This takes longer than usual. It is saved here: come back later and press Continue.');
      // A service that does not answer once is asked again.
      const seen = await deps.follow(s.flow).catch(() => null);
      if (seen && !seen.flow.transfer) {
        keep({ ...s, flow: seen.flow });
        if (seen.status?.state === 'failed') throw new StepsError(seen.status.reason);
        continue;
      }
      if (seen?.status?.state === 'needsClaim') {
        const { claim, amountRaw, asset } = seen.status;
        stop();
        deps.step(`It is there. ${claim.label} on ${networkName(to)}: confirm in your wallet…`);
        try {
          const { hash, mined } = await deps.send(claim);
          await mined;
          keep({ ...s, flow: advance(s.flow, { kind: 'ARRIVED', money: { network: to, token: tokenOf(to, asset), amount: BigInt(amountRaw) }, hash }) });
        } catch (error) {
          // Anyone may deliver it, so it can have been done by someone else in the meantime.
          const after = await deps.follow(s.flow).catch(() => null);
          if (!after || after.flow.transfer) throw error;
          keep({ ...s, flow: after.flow });
        }
        continue;
      }
      await deps.sleep(POLL_MS);
      continue;
    }

    polls = 0;
    deps.step('Checking the price once more…');
    const stage = await deps.prepare(s);
    if (!stage) return s;
    const now = agreedOf(stage, action.money);
    const before = s.agreed[s.flow.next];
    if (!before || worse(before, now)) {
      keep({ ...s, agreed: { ...s.agreed, [s.flow.next]: now } });
      throw new PriceMoved(`The price changed. This step now gives about ${show(now)}. Nothing was signed; press Continue if that is fine.`);
    }

    const network = action.money.network;
    const calls: Call[] = stage.kind === 'SEND' ? stage.route.legs[0].calls : stage.plan.calls.map((c) => ({ kind: 'evm', network, label: c.label, to: c.to, data: c.data, value: `${c.value}` }));
    if (calls.length === 0) {
      if (stage.kind !== 'RUN') throw new StepsError('This route has nothing to sign.');
      // The money already is what these steps ask for.
      const left = stage.plan.left;
      keep({ ...s, flow: advance(s.flow, { kind: 'RAN', until: stage.until, left: left && { network, token: left.token, amount: left.expected }, hash: '' }) });
      continue;
    }
    for (const [i, call] of calls.entries()) {
      stop();
      deps.step(`${call.label} on ${networkName(network)}: confirm in your wallet (${i + 1} of ${calls.length})…`);
      const { hash, mined } = await deps.send(call);
      if (i < calls.length - 1) {
        await mined;
        continue;
      }
      // Watched from the saved record from here on, whether or not this page stays open.
      mined.catch(() => undefined);
      if (stage.kind === 'RUN') keep({ ...s, sent: { hash: hash as Hex, network: stage.network, until: stage.until } });
      else keep({ ...s, flow: deps.paid(s, stage, hash) });
    }
  }
}
