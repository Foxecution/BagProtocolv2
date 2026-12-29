import type { Hex } from 'viem';
import type { Signer } from '@bagprotocol/stellar';
import { fromBigJson, toBigJson } from '@/lib/automation/json';
import { composePurchase, composeSweep } from '@/lib/bag-composer/compose';
import type { Call, Leg, QuoteRequest } from '@/lib/bridge-router/types';
import { isEvmNetwork, networkName, type AppNetwork } from '@/lib/config/networks';
import type { BagChain } from '@/lib/config/chains';
import { closePosition, openPosition, planOpening, type OnStep, type PositionBook } from './actions';
import { AAVE_ARM, builtInArms, presetsFor, type WeightedArm } from './catalog';
import { TransactionRevertedError, loadPositions, savePositions, sendCalls, strategyDeps } from './client';
import {
  MAX_TRANSFER_COST_BPS, advance, judgeBranch, nextStep, reshare, type Asset, type Branch, type BranchPlan, type Event, type Journey, type Money, type Step,
} from './journey';
import { applyReceipt, isEmpty, payToken } from './ledger';
import { aaveStatus } from './reads';

// Carries out the steps of lib/strategy/journey.ts in the browser: the only place where a strategy that spans networks
// touches wallets, bridges and storage. Every confirmed step is stored before the next one starts.

const ZERO = BigInt(0);
/** Left in the wallet for fees when the money itself is ETH. */
const GAS_RESERVE = BigInt(20_000_000_000_000);
const STORE = 'bag-protocol:octopus-journeys';

// The router and the Stellar side load the Stellar SDK, so neither is loaded before it is needed.
// Loaded once; a failed download is tried again.
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | null = null;
  return () => (loaded ??= load().catch((err) => {
    loaded = null;
    throw err;
  }));
}
const router = once(() => import('@/lib/bridge-router'));
const stellar = once(() => import('./stellar-branch'));

export class TransferCostError extends Error {
  constructor(public readonly costBps: number, public readonly from: AppNetwork, public readonly to: AppNetwork) {
    super(`Moving this from ${networkName(from)} to ${networkName(to)} would now cost about ${(costBps / 100).toFixed(1)}% of it.`);
  }
}

export function loadJourneys(): Journey[] {
  try {
    const saved = window.localStorage.getItem(STORE);
    const list = saved ? fromBigJson<Journey[]>(saved) : [];
    return Array.isArray(list) ? list.filter((j) => j && Array.isArray(j.branches)) : [];
  } catch {
    return [];
  }
}

/** Throws when the browser cannot keep it: unlike a position, money on its way must not be forgotten. */
export function saveJourney(journey: Journey): void {
  window.localStorage.setItem(STORE, toBigJson([journey, ...loadJourneys().filter((j) => j.id !== journey.id)]));
}

export function removeJourney(id: string): void {
  window.localStorage.setItem(STORE, toBigJson(loadJourneys().filter((j) => j.id !== id)));
}

/** Books one event on the stored journey. Always read fresh, so two branches never overwrite each other. */
export function record(journeyId: string, network: AppNetwork, event: Event): Journey {
  const journey = loadJourneys().find((j) => j.id === journeyId);
  if (!journey) throw new Error('This strategy is no longer in the list.');
  const next = { ...journey, branches: journey.branches.map((b) => (b.network === network ? advance(b, event) : b)) };
  saveJourney(next);
  return next;
}

export const bookOf = (chain: BagChain, owner: string): PositionBook => ({ get: () => loadPositions(chain, owner), set: (next) => savePositions(chain, owner, next) });

const payOf = (asset: Asset) => (asset === 'eth' ? 'NATIVE' : 'STABLE');
const assetOf = (money: Money) => {
  if (money.asset === 'xlm') throw new Error('XLM cannot leave Stellar.');
  return money.asset;
};

/** The arms of a ready-made mix that are open now. */
export async function armsOf(chain: BagChain, presetId: string): Promise<WeightedArm[]> {
  const arms = builtInArms(chain);
  const aave = arms.find((a) => a.kind === 'AAVE');
  const status = aave?.kind === 'AAVE' ? await aaveStatus(strategyDeps(chain).client, chain, aave.asset) : null;
  const mix = presetsFor(chain, status && (!status.open || status.room === ZERO) ? [AAVE_ARM] : []).find((p) => p.id === presetId)?.mix;
  if (!mix) throw new Error('This mix does not exist on this network.');
  return arms.flatMap((arm) => (mix[arm.id] ? [{ arm, weightBps: mix[arm.id] * 100 }] : []));
}

export function transferRequest(journey: Pick<Journey, 'owner'>, money: Money, to: AppNetwork, allowExpensive: boolean): QuoteRequest {
  const address = (n: AppNetwork) => {
    const found = isEvmNetwork(n) ? journey.owner.evm : journey.owner.stellar;
    if (!found) throw new Error(`Connect your ${isEvmNetwork(n) ? 'EVM' : 'Stellar'} wallet first.`);
    return found;
  };
  return {
    from: { network: money.network, asset: assetOf(money), amountRaw: money.amount.toString() },
    to: { network: to, asset: 'stable' },
    sender: address(money.network), recipient: address(to),
    ...(journey.owner.evm ? { middle: journey.owner.evm as Hex } : {}),
    allowExpensive,
  };
}

export interface RunnerContext {
  /** The connected wallets. A step whose wallet is missing or different throws before anything is signed. */
  evm: string | null;
  stellar: Signer | null;
  say: (text: string) => void;
  /** After every change to the stored journey. */
  changed: (journey: Journey) => void;
}

function evmOwner(j: Journey, c: RunnerContext): Hex {
  if (!j.owner.evm || c.evm?.toLowerCase() !== j.owner.evm.toLowerCase()) throw new Error(`Connect the wallet that started this strategy (${short(j.owner.evm)}).`);
  return j.owner.evm as Hex;
}
function stellarSigner(j: Journey, c: RunnerContext): Signer {
  if (!c.stellar || c.stellar.address !== j.owner.stellar) throw new Error(`Connect the Stellar wallet that started this strategy (${short(j.owner.stellar)}).`);
  return c.stellar;
}
const short = (a: string | null) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : 'none');

const evmCalls = (calls: Call[]) =>
  calls.map((c) => {
    if (c.kind !== 'evm') throw new Error('This step belongs to a Stellar wallet.');
    return { to: c.to, data: c.data, value: BigInt(c.value), label: c.label };
  });

async function requireGas(chain: BagChain, owner: Hex): Promise<bigint> {
  const balance = await strategyDeps(chain).client.getBalance({ address: owner });
  if (balance === ZERO) throw new Error(`You need a little test ETH on ${networkName(chain)} for network fees. Your money is safe; add ETH and continue.`);
  return balance;
}

/** Runs the branch's next step and returns the journey after it. WAIT looks once and returns the same journey when nothing changed. */
export async function runStep(j: Journey, b: Branch, step: Step, c: RunnerContext): Promise<Journey> {
  const book = (e: Event) => {
    const next = record(j.id, b.network, e);
    c.changed(next);
    return next;
  };
  const onStep = (where: AppNetwork): OnStep => (label, i, n) => c.say(`${networkName(where)}: ${label}${n > 1 ? ` (${i} of ${n})` : ''}. Confirm in your wallet…`);

  switch (step.kind) {
    case 'NONE':
      return j;

    case 'SEND': {
      c.say(`Finding the cheapest way from ${networkName(step.from)} to ${networkName(step.to)}…`);
      const evmFrom = isEvmNetwork(step.from) ? step.from : null;
      const balance = evmFrom ? await requireGas(evmFrom, evmOwner(j, c)) : ZERO;
      // Sending every last wei would leave nothing for the fee.
      const spare = step.money.asset === 'eth' && balance < step.money.amount + GAS_RESERVE ? balance - GAS_RESERVE : step.money.amount;
      if (spare <= ZERO) throw new Error('What is left is needed for network fees.');
      const money = { ...step.money, amount: spare };
      const { quote } = await router();
      const { options, unavailable } = await quote(transferRequest(j, money, step.to, true));
      const option = options[0];
      if (!option) throw new Error(`No bridge can move this from ${networkName(step.from)} to ${networkName(step.to)} right now. ${unavailable[0]?.reason ?? ''}`.trim());
      if (option.costBps >= b.maxCostBps) throw new TransferCostError(option.costBps, step.from, step.to);
      const leg = option.legs[0];
      if (leg.sent.asset !== leg.received.asset) return swapAsset(evmFrom!, evmOwner(j, c), money, leg.received.asset, onStep(step.from), book);
      return send(j, c, leg, money, book, onStep(step.from));
    }

    case 'WAIT': case 'CLAIM': {
      const t = step.transfer;
      const { status } = await router();
      const now = await status(t);
      if (now.state === 'pending') {
        if (isEvmNetwork(t.from) && (await reverted(t.from, t.sourceTxHash as Hex))) return book({ kind: 'REVERTED' });
        return j;
      }
      if (now.state === 'failed') return book({ kind: 'REVERTED' });
      if (now.state === 'refunded') return book({ kind: 'REFUNDED', hash: now.refundTxHash });
      const money: Money = { network: t.to, asset: now.asset, amount: BigInt(now.amountRaw) };
      if (now.state === 'arrived') return book({ kind: 'ARRIVED', money, hash: now.destinationTxHash });
      if (step.kind === 'WAIT') return book({ kind: 'CLAIMABLE' });
      let hash: string;
      if (isEvmNetwork(t.to)) {
        const owner = evmOwner(j, c);
        await requireGas(t.to, owner);
        hash = await sendCalls(t.to, owner, evmCalls([now.claim]), { onStep: onStep(t.to), onReceipt: () => {} });
      } else {
        if (now.claim.kind !== 'stellar') throw new Error('This step belongs to an EVM wallet.');
        c.say('Stellar: receive the USDC. Confirm in your Stellar wallet…');
        hash = await (await stellar()).sendOperation(now.claim.operationXdr, stellarSigner(j, c));
      }
      return book({ kind: 'ARRIVED', money, hash });
    }

    case 'SWAP': {
      const signer = stellarSigner(j, c);
      c.say(`Stellar: swap for ${step.to === 'xlm' ? 'XLM' : 'USDC'}. Confirm in your Stellar wallet…`);
      const { hash, received } = await (await stellar()).swapOnStellar(step.to === 'xlm' ? 'xlm' : 'stable', step.money.amount, b.maxCostBps, signer);
      return book({ kind: 'SWAPPED', money: { network: 'stellar', asset: step.to, amount: received }, hash });
    }

    case 'OPEN': {
      if (!isEvmNetwork(step.network)) {
        const signer = stellarSigner(j, c);
        c.say(`Stellar: open ${b.strategy.name}. Confirm in your Stellar wallet…`);
        const { hash, units } = await (await stellar()).openOnStellar(Number(b.strategy.id), step.money.amount, b.maxCostBps, signer);
        return book({ kind: 'OPENED', position: { id: b.strategy.id, units }, hash });
      }
      const chain = step.network;
      const owner = evmOwner(j, c);
      const balance = await requireGas(chain, owner);
      const amount = step.money.asset === 'eth' && balance < step.money.amount + GAS_RESERVE ? balance - GAS_RESERVE : step.money.amount;
      if (amount <= ZERO) throw new Error('What arrived is needed for network fees.');
      c.say(`${networkName(chain)}: finding the best routes…`);
      const { hash, position } = await openPosition({
        chain, owner, pay: payOf(step.money.asset), amount, arms: await armsOf(chain, b.strategy.id), name: b.strategy.name,
        maxImpactBps: Math.min(10_000, b.maxCostBps), book: bookOf(chain, owner), onStep: onStep(chain),
      });
      return book({ kind: 'OPENED', position: { id: position.id, units: null }, hash });
    }

    case 'CLOSE': {
      if (!isEvmNetwork(step.network)) {
        const signer = stellarSigner(j, c);
        c.say('Stellar: take everything back. Confirm in your Stellar wallet…');
        const closed = await (await stellar()).closeOnStellar(Number(step.position.id), step.position.units, signer);
        return book({ kind: 'CLOSED', money: { network: 'stellar', asset: 'xlm', amount: closed?.received ?? ZERO }, hash: closed?.hash ?? '' });
      }
      const chain = step.network;
      const owner = evmOwner(j, c);
      const positions = bookOf(chain, owner);
      const position = positions.get().find((p) => p.id === step.position.id);
      if (!position) throw new Error(`This position is no longer in the list on ${networkName(chain)}. Its tokens are in your wallet.`);
      const asset: Asset = position.pay === 'NATIVE' ? 'eth' : 'stable';
      let hash: string = position.txs[position.txs.length - 1];
      if (!isEmpty(position)) {
        c.say(`${networkName(chain)}: finding the best routes back…`);
        ({ hash } = await closePosition({ position, owner, armIds: position.arms.map((a) => a.arm.id), seen: null, book: positions, onStep: onStep(chain) }));
      }
      // Parts taken back earlier, on that network's own page, belong to it too.
      const closed = positions.get().find((p) => p.id === position.id);
      return book({ kind: 'CLOSED', money: { network: chain, asset, amount: closed?.takenOut ?? ZERO }, hash });
    }
  }
}

async function send(j: Journey, c: RunnerContext, leg: Leg, money: Money, book: (e: Event) => Journey, onStep: OnStep): Promise<Journey> {
  const sent = (hash: string) => book({ kind: 'SENT', hash, transfer: { carrier: leg.carrier, bridge: leg.bridge, from: leg.from, to: leg.to, sourceTxHash: hash, sent: money, startedAt: Date.now(), needsClaim: false } });
  if (!isEvmNetwork(leg.from)) {
    const signer = stellarSigner(j, c);
    const { sendOperation } = await stellar();
    let hash = '';
    for (const [i, call] of leg.calls.entries()) {
      if (call.kind !== 'stellar') throw new Error('This step belongs to an EVM wallet.');
      onStep(call.label, i + 1, leg.calls.length);
      hash = await sendOperation(call.operationXdr, signer);
    }
    return sent(hash);
  }
  let next: Journey | null = null;
  try {
    await sendCalls(leg.from, evmOwner(j, c), evmCalls(leg.calls), { onStep, onReceipt: () => {}, onLastSent: (hash) => { next = sent(hash); } },
      // Never batched: a batch's hash is known only once it is confirmed, and a page closed before that would lose track
      // of the money. Across also reads its deposit back from the transaction itself, which a batch would wrap.
      { batch: false });
  } catch (err) {
    if (err instanceof TransactionRevertedError && next) book({ kind: 'REVERTED' });
    // Sent, but not confirmed while we looked: following it from its hash takes over.
    else if (next) return next;
    throw err;
  }
  return next!;
}

/** Turns the money into what the bridge carries, as its own step, so exactly what came out of the swap is sent. */
async function swapAsset(chain: BagChain, owner: Hex, money: Money, to: 'eth' | 'stable', onStep: OnStep, book: (e: Event) => Journey): Promise<Journey> {
  const deps = strategyDeps(chain);
  const [input, output] = [payToken(chain, payOf(money.asset)), payToken(chain, payOf(to))];
  const common = { chain, signerAddress: owner, slippageBps: 100, maxPriceImpactBps: 1_000 };
  const built = to === 'stable'
    ? await composePurchase({ ...common, inputTokenAddress: input.address, inputAmountRaw: money.amount.toString(), legs: [{ address: output.address, symbol: output.symbol, weightBps: 10_000 }] }, deps)
    : await composeSweep({ ...common, inputs: [{ address: input.address, symbol: input.symbol, amountRaw: money.amount.toString() }], outputTokenAddress: output.address, nativeOutput: true }, deps);
  const { encodeFunctionData, erc20Abi } = await import('viem');
  const tx = built.transactionRequest;
  let received = ZERO;
  const hash = await sendCalls(chain, owner, [
    ...built.approvals.map((a) => ({ to: a.token as Hex, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.spender as Hex, BigInt(a.amountRaw)] }), value: ZERO, label: `Allow exactly this amount of ${input.symbol}` })),
    { to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value), label: `Swap ${input.symbol} for ${output.symbol}` },
  ], {
    onStep,
    // The ledger already knows how to read a swap: buying `output` books it as money taken out of an empty position.
    onReceipt: (r) => {
      const empty = { id: 'swap', chain, name: '', pay: payOf(to), createdAt: 0, putIn: ZERO, takenOut: ZERO, arms: [], txs: [] } as const;
      received += applyReceipt({ ...empty, arms: [], txs: [] }, deps.composer, { owner, split: {}, kept: [] }, r).takenOut;
    },
  });
  if (received === ZERO) throw new Error('The swap went through but its result could not be read. The money is in your wallet.');
  return book({ kind: 'SWAPPED', money: { ...money, asset: to, amount: received }, hash });
}

async function reverted(chain: BagChain, hash: Hex): Promise<boolean> {
  const receipt = await strategyDeps(chain).client.getTransactionReceipt({ hash }).catch(() => null);
  return receipt?.status === 'reverted';
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POLL_MS = 5_000;

/**
 * Carries every branch as far as it goes: sends first, then follows what is on its way. A branch that fails is left where
 * it stopped, with the reason, and the others go on. Ends when nothing moves any more, or when `stopped` says so.
 */
export async function runJourney(id: string, c: RunnerContext, stopped: () => boolean): Promise<Partial<Record<AppNetwork, Error>>> {
  const errors: Partial<Record<AppNetwork, Error>> = {};
  while (!stopped()) {
    let acted = false;
    let waiting = false;
    const networks = loadJourneys().find((j) => j.id === id)?.branches.map((b) => b.network) ?? [];
    for (const network of networks) {
      if (stopped() || errors[network]) continue;
      const j = loadJourneys().find((x) => x.id === id);
      const b = j?.branches.find((x) => x.network === network);
      if (!j || !b) continue;
      const step = nextStep(j, b);
      if (step.kind === 'NONE') continue;
      try {
        const after = await runStep(j, b, step, c);
        if (step.kind === 'WAIT' && after === j) waiting = true;
        else acted = true;
      } catch (err) {
        // A look that failed is repeated; only something the user was asked for stops the branch.
        if (step.kind === 'WAIT') waiting = true;
        else errors[network] = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (acted) continue;
    if (!waiting) break;
    c.say('Waiting for the money to arrive. You can close this page and continue later…');
    await pause(POLL_MS);
  }
  return errors;
}

// ---- Before the start ----

export interface Share {
  network: AppNetwork;
  shareBps: number;
  strategy: { id: string; name: string };
}

export interface BranchPreview {
  share: Share;
  plan: BranchPlan;
  /** What this branch gets of the payment. Zero when it is left out. */
  pays: bigint;
  bridge: string | null;
  arrives: Money | null;
  /** The largest single loss shown, in the transfer or in the swaps on arrival. */
  highestCostBps: number;
  /** Wallet confirmations on the way and on arrival. Null when opening could not be worked out. */
  signatures: number | null;
  warnings: string[];
  /** Why it is left out, or null. */
  reason: string | null;
}

/** Nothing is asked in anyone's name: any address prices the same. */
const NOBODY = '0x000000000000000000000000000000000000dEaD';

/** What starting would cost, per branch: transfer, confirmations and what stands in the way. Sends nothing. */
export async function previewJourney(input: {
  owner: Journey['owner']; from: AppNetwork; asset: Asset; amount: bigint; shares: Share[]; insist: readonly AppNetwork[];
}): Promise<BranchPreview[]> {
  const { from, asset, amount } = input;
  const owner = { evm: input.owner.evm ?? NOBODY, stellar: input.owner.stellar };
  const shares = input.shares.filter((s) => s.shareBps > 0);
  const part = (bps: number) => (amount * BigInt(bps)) / BigInt(10_000);

  const judged = await Promise.all(shares.map(async (share) => {
    const { network } = share;
    if (network === from) return { share, plan: judgeBranch(from, network, null), option: null, reason: null };
    if (network === 'stellar' && !owner.stellar) return { share, plan: judgeBranch(from, network, null), option: null, reason: 'Connect a Stellar wallet to include it.' };
    const { quote } = await router();
    const { options, unavailable } = await quote(transferRequest({ owner }, { network: from, asset, amount: part(share.shareBps) }, network, true));
    const option = options[0] ?? null;
    // Strategies there take XLM, and that swap is as unavoidable as the transfer.
    const swap = network === 'stellar' && option ? await (await stellar()).swapCost(BigInt(option.received.amountRaw)) : 0;
    const costBps = option && swap !== null ? Math.round(10_000 - ((10_000 - option.costBps) * (10_000 - swap)) / 10_000) : 10_000;
    const plan = judgeBranch(from, network, option && { costBps, signatures: option.signatures, seconds: option.seconds }, input.insist.includes(network));
    const reason = plan.included ? null : plan.reason === 'TOO_EXPENSIVE' ? `Getting it ${network === 'stellar' ? 'there and into XLM' : 'there'} would cost about ${(costBps / 100).toFixed(0)}% of it.` : (unavailable[0]?.reason ?? 'No bridge goes there right now.');
    return { share, plan, option, reason };
  }));

  const kept = reshare(shares, judged.map((x) => x.plan));
  return Promise.all(judged.map(async ({ share, plan, option, reason }): Promise<BranchPreview> => {
    const shareBps = kept.find((k) => k.network === share.network)?.shareBps ?? 0;
    const pays = part(shareBps);
    const none = { share: { ...share, shareBps }, plan, pays, bridge: null, arrives: null, highestCostBps: plan.transfer?.costBps ?? 0, signatures: null, warnings: [], reason };
    if (!plan.included) return none;
    // Quoted for the share before others dropped out, so scaled to what it pays now.
    const arrives: Money = option
      ? { network: share.network, asset: option.received.asset, amount: (BigInt(option.received.amountRaw) * BigInt(shareBps)) / BigInt(share.shareBps) }
      : { network: share.network, asset, amount: pays };
    const warnings = option ? [...option.warnings] : [];
    let opening: number | null = null;
    let highestCostBps = none.highestCostBps;
    if (!isEvmNetwork(share.network)) {
      opening = 2; // Swap to XLM, open.
      if (!option) highestCostBps = (await (await stellar()).swapCost(pays)) ?? 0;
    } else {
      const chain = share.network;
      const deps = strategyDeps(chain);
      if (input.owner.evm && (await deps.client.getBalance({ address: input.owner.evm as Hex }).catch(() => null)) === ZERO) {
        warnings.unshift(`You have no test ETH on ${networkName(chain)} for network fees. Add a little before the money arrives.`);
      }
      const arms = await armsOf(chain, share.strategy.id);
      const opened = await planOpening(deps, { chain, owner: owner.evm as Hex, pay: payOf(arrives.asset), amount: arrives.amount, arms, maxImpactBps: 10_000 }).catch(() => null);
      opening = opened?.calls.length ?? null;
      highestCostBps = Math.max(highestCostBps, opened?.impactBps ?? 0);
      if (opening === null) warnings.push('The strategy could not be priced just now. The money would wait in your wallet there.');
    }
    if (highestCostBps >= MAX_TRANSFER_COST_BPS && highestCostBps > none.highestCostBps) warnings.push(`A swap on arrival loses about ${(highestCostBps / 100).toFixed(0)}% of what it takes, because the test pools are small.`);
    return { ...none, highestCostBps, bridge: option ? option.legs.map((l) => l.bridge).join(' + ') : null, arrives, signatures: opening === null ? null : opening + (option?.signatures ?? 0), warnings };
  }));
}

/** Stores a new journey. Nothing has been signed yet: every branch's money is still where the user paid. */
export function startJourney(input: { owner: Journey['owner']; from: AppNetwork; asset: Asset; amount: bigint; previews: BranchPreview[] }): Journey {
  const { owner, from, asset } = input;
  const included = input.previews.filter((p) => p.plan.included && p.pays > ZERO);
  if (included.length === 0) throw new Error('No branch is left to invest in.');
  const journey: Journey = {
    id: `${Date.now()}`, createdAt: Date.now(), from, returnTo: from, owner,
    paid: { network: from, asset, amount: included.reduce((s, p) => s + p.pays, ZERO) },
    branches: included.map(({ share, pays, highestCostBps }) => ({
      network: share.network, shareBps: share.shareBps, strategy: share.strategy, goal: 'INVEST', money: { network: from, asset, amount: pays }, transfer: null, position: null,
      // What the user saw and accepted, with room for the price to move a little.
      maxCostBps: Math.min(10_000, Math.max(MAX_TRANSFER_COST_BPS, highestCostBps + 200)), log: [],
    })),
  };
  saveJourney(journey);
  return journey;
}

export function setReturn(id: string, returnTo: AppNetwork): void {
  const journey = loadJourneys().find((j) => j.id === id);
  if (journey) saveJourney({ ...journey, returnTo });
}

/** One tab at a time: two of them acting on the same record would send the money twice. False when another tab is at it. */
export async function exclusively(id: string, work: () => Promise<void>): Promise<boolean> {
  if (!navigator.locks) return work().then(() => true);
  return navigator.locks.request(`bag-octopus-${id}`, { ifAvailable: true }, async (lock) => {
    if (lock) await work();
    return lock !== null;
  });
}

/** Looks once at everything on its way. Asks the wallet for nothing. */
export async function lookAt(id: string, changed: (j: Journey) => void): Promise<void> {
  for (const { network } of loadJourneys().find((j) => j.id === id)?.branches ?? []) {
    const j = loadJourneys().find((x) => x.id === id);
    const b = j?.branches.find((x) => x.network === network);
    if (!j || !b) continue;
    const step = nextStep(j, b);
    if (step.kind === 'WAIT') await runStep(j, b, step, { evm: null, stellar: null, say: () => {}, changed }).catch(() => {}); // Asked again later.
  }
}
