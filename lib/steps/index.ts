import { createPublicClient, getAddress, http, isAddressEqual, parseEventLogs, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { routeSearch } from '../bag-composer/compose';
import { ownComposerAddress } from '../bag-composer/config';
import { quote as quoteBridges, status as bridgeStatus, type QuoteResult, type RouteOption, type TransferStatus } from '../bridge-router';
import { BAG_CHAINS, type BagChain } from '../config/chains';
import { deployedAddress } from '../config/deployments';
import { BAG_STEPS_ABI } from './abi';
import { advance, checkFlow, nextAction, tokenOf, type Action, type FlowRecord } from './flow';
import { planSteps, type StagePlan, type StepsDeps } from './plan';
import { simulateCalls, type Simulated } from './simulate';
import { StepsError, type Money, type NetworkId, type Step, type Transfer } from './types';

export * from './types';
export * from './flow';
export { planSteps, type StagePlan, type StepGain } from './plan';
export { simulateCalls } from './simulate';

// Chained steps over BAG's networks: quote the whole chain, prepare the next signature, follow a transfer.
// docs/STEPS.md. Works in a browser with public nodes only. Signs and sends nothing.

const ZERO = BigInt(0);
const ADDRESS_ENV: Record<BagChain, string | undefined> = {
  robinhood: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_ROBINHOOD_TESTNET,
  base: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_BASE_TESTNET,
  arbitrum: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_ARBITRUM_TESTNET,
};

const clients = new Map<BagChain, PublicClient>();

export function stepsDeps(chain: BagChain): StepsDeps {
  const composer = ownComposerAddress(chain);
  const steps = deployedAddress('steps', chain, ADDRESS_ENV[chain]);
  if (!composer || !steps) throw new StepsError(`Chained steps are not set up on ${BAG_CHAINS[chain].name}.`);
  let client = clients.get(chain);
  if (!client) {
    client = createPublicClient({ chain: BAG_CHAINS[chain].viemChain, transport: http(BAG_CHAINS[chain].publicRpcUrls[0], { retryCount: 4 }) }) as PublicClient;
    clients.set(chain, client);
  }
  // The second price opinion lives on the server; the pools' own round trip still guards every swap.
  return { client, composer, steps: getAddress(steps), search: routeSearch(chain, client), now: Date.now, referenceImpactBps: async () => null };
}

export interface Owners {
  /** The user's own 0x… address. */
  evm: Hex;
  /** Needed only when the chain touches Stellar. */
  stellar?: string;
}

export interface World {
  deps(chain: BagChain): StepsDeps;
  bridges(request: Parameters<typeof quoteBridges>[0]): Promise<QuoteResult>;
  status(transfer: Transfer): Promise<TransferStatus>;
}
const LIVE: World = { deps: stepsDeps, bridges: (r) => quoteBridges(r), status: (t) => bridgeStatus(t) };

export type PreparedStage =
  | { kind: 'RUN'; network: BagChain; until: number; plan: StagePlan; simulated: Simulated | null }
  | { kind: 'SEND'; route: RouteOption };

const ownerOn = (o: Owners, network: NetworkId): string => {
  const owner = network === 'stellar' ? o.stellar : o.evm;
  if (!owner) throw new StepsError('Connect a Stellar wallet for this chain of steps.');
  return owner;
};

export interface Limits {
  slippageBps?: number;
  maxImpactBps?: number;
}

/** `ahead`: the money has not arrived yet, so it is lent to the simulation. */
async function prepareAction(world: World, owners: Owners, action: Extract<Action, { kind: 'RUN' | 'SEND' }>, limits: Limits, ahead: boolean): Promise<PreparedStage> {
  if (action.kind === 'SEND') {
    const { money, to, asset, from } = action;
    const { options, unavailable } = await world.bridges({
      from: { network: money.network, asset: from, amountRaw: money.amount.toString() },
      to: { network: to, asset },
      sender: ownerOn(owners, money.network), recipient: ownerOn(owners, to),
    });
    // One crossing per bridge step, so that the record always knows where the money is.
    const route = options.find((o) => o.legs.length === 1);
    if (!route) throw new StepsError(`No bridge can take this now. ${unavailable.map((u) => `${u.bridge}: ${u.reason}`).join(' ')}`.trim());
    return { kind: 'SEND', route };
  }
  const deps = world.deps(action.network);
  const plan = await planSteps(deps, { owner: owners.evm, money: action.money, steps: action.steps, ...limits });
  if (plan.calls.length === 0) return { kind: 'RUN', network: action.network, until: action.until, plan, simulated: null };
  let simulated: Simulated | null = null;
  if (!ahead) simulated = await simulateCalls(deps.client, owners.evm, plan.calls);
  else {
    const token = action.money.token as Hex;
    simulated = await simulateCalls(deps.client, owners.evm, plan.calls, { token, amount: action.money.amount, from: deps.search.venues.poolManager }).catch((e: Error) => {
      if (e.message.includes('before the money arrives')) return null;
      throw e;
    });
  }
  return { kind: 'RUN', network: action.network, until: action.until, plan, simulated };
}

/** What to sign next, priced now and run on the node first. Null when nothing is left, or while money is on its way. */
export async function prepareNext(f: FlowRecord, owners: Owners, limits: Limits = {}, world: World = LIVE): Promise<PreparedStage | null> {
  const action = nextAction(f);
  return action.kind === 'RUN' || action.kind === 'SEND' ? prepareAction(world, owners, action, limits, false) : null;
}

export interface FlowQuote {
  stages: PreparedStage[];
  /** What remains as money at the end. */
  end: Money | null;
  /** Transactions to sign, approvals included. A wallet that can batch signs once per stage. */
  signatures: number;
  seconds: number;
}

/**
 * The whole chain, stage by stage, before anything is signed. Each stage is priced on what the one before is expected to
 * deliver, and quoted again when it is reached. The first stage is run with the money in the wallet; a later one with money
 * lent to the simulation (`simulated` is null where that is not possible).
 */
export async function quoteFlow(from: Money, steps: Step[], owners: Owners, limits: Limits = {}, world: World = LIVE): Promise<FlowQuote> {
  checkFlow(from, steps);
  let f: FlowRecord = { id: 'quote', createdAt: 0, from, steps, next: 0, money: from, transfer: null, paused: false, log: [] };
  const stages: PreparedStage[] = [];
  for (let action = nextAction(f); action.kind === 'RUN' || action.kind === 'SEND'; action = nextAction(f)) {
    const stage = await prepareAction(world, owners, action, limits, stages.length > 0);
    stages.push(stage);
    if (stage.kind === 'RUN') {
      const { left } = stage.plan;
      f = advance(f, { kind: 'RAN', until: stage.until, left: left && { network: stage.network, token: left.token, amount: left.expected }, hash: '' });
    } else {
      f = advance(f, { kind: 'SENT', transfer: transferOf(stage.route, action.money, '', 0) });
      f = advance(f, { kind: 'ARRIVED', money: moneyOf(stage.route.legs[0].to, stage.route.received), hash: null });
    }
  }
  const calls = stages.map((s) => (s.kind === 'RUN' ? s.plan.calls.length : s.route.signatures));
  return { stages, end: f.money, signatures: calls.reduce((a, b) => a + b, 0), seconds: stages.reduce((sum, s) => sum + (s.kind === 'SEND' ? s.route.seconds : 0), 0) };
}

const moneyOf = (network: NetworkId, r: { asset: 'stable' | 'eth'; amountRaw: string }): Money => ({ network, token: tokenOf(network, r.asset), amount: BigInt(r.amountRaw) });

function transferOf(route: RouteOption, sent: Money, sourceTxHash: string, startedAt: number): Transfer {
  const { carrier, bridge, from, to } = route.legs[0];
  return { carrier, bridge, from, to, sent, sourceTxHash, startedAt };
}

/** The record after a prepared stage's last transaction confirmed. Reads what is left from the receipt, never from the quote. */
export function recordRun(f: FlowRecord, stage: Extract<PreparedStage, { kind: 'RUN' }>, steps: Hex, owner: Hex, receipt: Pick<TransactionReceipt, 'logs' | 'transactionHash' | 'status'>): FlowRecord {
  if (receipt.status !== 'success') throw new StepsError('The transaction failed on chain. Nothing in it took effect.');
  const own = receipt.logs.filter((l) => isAddressEqual(l.address, steps));
  const [returned] = parseEventLogs({ abi: BAG_STEPS_ABI, eventName: 'Returned', logs: own }).filter((e) => isAddressEqual(e.args.user, owner));
  const left = returned && returned.args.amount > ZERO ? { network: stage.network, token: returned.args.token, amount: returned.args.amount } : null;
  return advance(f, { kind: 'RAN', until: stage.until, left, hash: receipt.transactionHash });
}

/** The record after the payment into the bridge confirmed. The hash alone is enough to follow it, also after a reload. */
export const recordSent = (f: FlowRecord, stage: Extract<PreparedStage, { kind: 'SEND' }>, sourceTxHash: string, now = Date.now()): FlowRecord => {
  if (!f.money) throw new StepsError('There is no money to send.');
  return advance(f, { kind: 'SENT', transfer: transferOf(stage.route, f.money, sourceTxHash, now) });
};

/** Asks the bridge once. `claim` is a transaction anyone may send to hand the money over; call this again after it. */
export async function follow(f: FlowRecord, world: World = LIVE): Promise<{ flow: FlowRecord; status: TransferStatus | null }> {
  if (!f.transfer) return { flow: f, status: null };
  const status = await world.status(f.transfer);
  if (status.state === 'arrived') return { flow: advance(f, { kind: 'ARRIVED', money: moneyOf(f.transfer.to, status), hash: status.destinationTxHash }), status };
  // The payment itself failed, so the money never left.
  if (status.state === 'failed') return { flow: advance(f, { kind: 'REFUNDED', hash: null }), status };
  if (status.state === 'refunded') return { flow: advance(f, { kind: 'REFUNDED', hash: status.refundTxHash }), status };
  return { flow: f, status };
}

/** True for ETH, whose balance pays for gas too. */
export const isEth = (m: Money) => m.token === zeroAddress;
