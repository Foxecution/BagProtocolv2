import { encodeFunctionData, erc20Abi, isAddressEqual, parseEventLogs, type Hex } from 'viem';
import { BAG_ARRIVAL_ABI, decodeOrder } from '../bag-arrival/order';
import { DEPLOYMENTS } from '../config/deployments';
import { quote as askRouter } from './index';
import { evm, nameOf, type EvmId, type EvmNetwork } from './networks';
import { DRIFT_BPS, followTransfer, pay, stillGood, type EvmBasket, type Transfer, type TransferDeps, type TransferEnd } from './transfer';
import { BridgeRouterError, type Call, type QuoteRequest, type QuoteResult, type RouteOption } from './types';

// A Bag bought from another network with nothing to sign on its own: the payment carries the order, and Circle's
// delivery buys the basket as the money arrives (docs/BAG_ARRIVAL.md). BAG's server plans the order and, once it ran,
// adds the purchase to the buyer's position.

export interface BasketPlan {
  request: QuoteRequest;
  route: RouteOption;
  basket: EvmBasket;
}
export interface BasketAsk {
  bagId: string;
  /** The Bag's network. */
  network: EvmId;
  from: { network: EvmId; amountRaw: string };
  /** Pays, and receives the Bag. */
  owner: string;
}

export class ServerRefusal extends BridgeRouterError {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
export async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) throw new ServerRefusal('BAG could not be reached.', 0);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ServerRefusal(data.error ?? 'BAG could not answer just now.', res.status);
  return data;
}

export interface BasketDeps {
  quote(request: QuoteRequest): Promise<QuoteResult>;
  /** An order for about this much, and the address the money goes to. */
  plan(bagId: string, amountRaw: string): Promise<{ order: Hex; vault: Hex }>;
}
const DEPS: BasketDeps = { quote: askRouter, plan: (bagId, amountRaw) => post(`/api/bags/${bagId}/arrival/plan`, { amountRaw }) };

/** The arriving money has to cover what the order was planned for, or the purchase would only wait there. */
function covered(route: RouteOption, basket: EvmBasket): RouteOption {
  if (BigInt(route.received.minimumRaw) < decodeOrder(basket.order).minAmountIn) throw new BridgeRouterError('The price moved. Nothing was sent. Look at the new prices first.');
  return route;
}

/** Null when it cannot be bought this way. `arrivesRaw`: what an earlier plan said will arrive. */
export async function planBasket(ask: BasketAsk, deps: BasketDeps = DEPS, arrivesRaw?: string): Promise<BasketPlan | null> {
  if (!DEPLOYMENTS[ask.network].landing || ask.from.network === ask.network) return null;
  const price = async (amountRaw: string): Promise<BasketPlan | null> => {
    const basket: EvmBasket = { bagId: ask.bagId, network: ask.network, ...(await deps.plan(ask.bagId, amountRaw)) };
    if (!isAddressEqual(decodeOrder(basket.order).owner, ask.owner as Hex)) throw new BridgeRouterError('You are signed in with another wallet than the one you pay with.');
    const request: QuoteRequest = {
      from: { network: ask.from.network, asset: 'stable', amountRaw: ask.from.amountRaw }, to: { network: ask.network, asset: 'stable' },
      sender: ask.owner, recipient: basket.vault, payload: basket.order, basket: true,
    };
    const route = (await deps.quote(request)).options.find((o) => o.legs[0].buysBasket);
    return route ? { request, route, basket } : null;
  };
  // Delivery is paid from the same money, and what it costs is only known with an order in hand.
  const arrives = arrivesRaw ?? (await price(ask.from.amountRaw))?.route.received.minimumRaw;
  const plan = arrives ? await price(arrives) : null;
  return plan && { ...plan, route: covered(plan.route, plan.basket) };
}

/** Plans again at today's prices, pays, and follows it to the end. Stops before paying if it got more expensive. */
export async function startBasket(deps: TransferDeps, ask: BasketAsk, shown: RouteOption, basketDeps: BasketDeps = DEPS): Promise<TransferEnd> {
  deps.step('Checking the price once more…');
  const now = await planBasket(ask, basketDeps, shown.received.minimumRaw);
  if (!now) throw new BridgeRouterError('This way is not available any more. Nothing was sent.');
  const { request, basket } = now;
  const again = async () => covered(stillGood((await basketDeps.quote(request)).options, shown), basket).legs[0];
  const sent = await pay(deps, stillGood([now.route], shown).legs[0], { to: request.to, recipient: request.recipient, acceptedBps: shown.costBps + DRIFT_BPS, basket }, again);
  return followTransfer(deps, sent);
}

/** Losing up to this much more is worth signing on one network only. */
const WORTH_ONE_NETWORK_BPS = 100;

/**
 * Which way to show first: buying in one go, or bringing over what is missing and buying here. `paidRaw` is the whole
 * purchase, `movedRaw` only what the second way moves.
 */
export function oneGoIsBetter(oneGo: { costBps: number; paidRaw: bigint }, bring: { costBps: number; movedRaw: bigint } | null, gasHere: boolean): boolean {
  if (!bring || !gasHere) return true;
  const more = oneGo.paidRaw * BigInt(oneGo.costBps) - bring.movedRaw * BigInt(bring.costBps);
  return more <= oneGo.paidRaw * BigInt(WORTH_ONE_NETWORK_BPS);
}

const arrivalOn = (network: EvmId) => DEPLOYMENTS[network].arrival as Hex;
const orderCall = (basket: EvmBasket, label: string, data: Hex): Call => ({ kind: 'evm', network: basket.network, label, to: arrivalOn(basket.network), data, value: '0' });

const LOOK_BACK = 9_000;
/** Some public nodes answer for 200 blocks at a time only. */
const SMALL_WINDOW = 200;
async function executedLogs(client: EvmNetwork['client'], address: Hex, vault: Hex) {
  const latest = Number(await client.getBlockNumber());
  const look = (from: number, to: number) => client.getContractEvents({ address, abi: BAG_ARRIVAL_ABI, eventName: 'Executed', args: { vault }, fromBlock: BigInt(Math.max(0, from)), toBlock: BigInt(to) });
  try {
    return await look(latest - LOOK_BACK, latest);
  } catch {
    // Newest first, a few at a time.
    for (let to = latest; to > Math.max(0, latest - LOOK_BACK); to -= SMALL_WINDOW * 5) {
      const ends = [0, 1, 2, 3, 4].map((i) => to - i * SMALL_WINDOW).filter((end) => end >= 0);
      const found = (await Promise.all(ends.map((end) => look(end - SMALL_WINDOW + 1, end)))).flat();
      if (found.length > 0) return found;
    }
    return [];
  }
}

/** The transaction that bought the basket, `held` while the money still waits there, or null when neither shows yet. */
export async function purchaseOf(basket: EvmBasket, hash: string | null): Promise<{ hash: string } | 'held' | null> {
  const [{ client }, order, address] = [evm(basket.network), decodeOrder(basket.order), arrivalOn(basket.network)];
  if (hash) {
    const receipt = await client.getTransactionReceipt({ hash: hash as Hex }).catch(() => null);
    if (!receipt) return null;
    const ran = parseEventLogs({ abi: BAG_ARRIVAL_ABI, eventName: 'Executed', logs: receipt.logs }).some((l) => isAddressEqual(l.address, address) && isAddressEqual(l.args.vault, basket.vault));
    if (ran) return { hash };
  }
  if ((await client.readContract({ address: order.tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [basket.vault] })) >= order.minAmountIn) return 'held';
  // Someone else ran it: anyone may.
  const logs = await executedLogs(client, address, basket.vault);
  return logs.length > 0 ? { hash: logs[logs.length - 1].transactionHash } : null;
}

export interface SettleDeps {
  purchaseOf(basket: EvmBasket, hash: string | null): Promise<{ hash: string } | 'held' | null>;
  book(basket: EvmBasket, hash: string): Promise<void>;
}
const SETTLE: SettleDeps = { purchaseOf, book: async ({ bagId, order }, txHash) => void (await post(`/api/bags/${bagId}/arrival/book`, { txHash, order })) };

/** The money is there. Finds out whether the basket was bought and has BAG add it to the position. */
export async function settleBasket(deps: Pick<TransferDeps, 'save' | 'step' | 'sleep' | 'cancelled'>, transfer: Transfer, basket: EvmBasket, hash: string | null, on: SettleDeps = SETTLE): Promise<TransferEnd> {
  deps.step('The money is there. Looking at the purchase…');
  let found: Awaited<ReturnType<typeof purchaseOf>> = null;
  // Public nodes lag behind each other.
  for (let i = 0; i < 8 && !found && !deps.cancelled(); i++) {
    if (i > 0) await deps.sleep(2_500);
    found = await on.purchaseOf(basket, hash).catch(() => null);
  }
  if (!found) throw new BridgeRouterError(`${nameOf(basket.network)} does not show the purchase yet. It is saved here: press Continue in a minute.`);
  if (found === 'held') {
    deps.save({ ...transfer, held: true });
    return { state: 'held' };
  }
  deps.step('Bought. Adding it to your portfolio…');
  let note: string | null = null;
  for (let i = 0; ; i++) {
    try {
      await on.book(basket, found.hash);
      break;
    } catch (error) {
      const { status = 0, message } = error as Partial<ServerRefusal>;
      if (status === 422 || status === 400) {
        note = `BAG could not add it to your portfolio: ${message}`;
        break;
      }
      if (status === 401) throw new BridgeRouterError('The basket is in your wallet. Sign in and press Continue to add it to your portfolio.');
      if (i === 2 || deps.cancelled()) throw new BridgeRouterError('The basket is in your wallet. Adding it to your portfolio did not work yet: press Continue in a minute.');
      await deps.sleep(4_000);
    }
  }
  deps.save(null);
  return { state: 'bought', network: basket.network, hash: found.hash, note };
}

/** Buys a held basket after all, at the prices the owner agreed to when paying. */
export async function retryBasket(deps: TransferDeps, transfer: Transfer): Promise<TransferEnd> {
  const basket = transfer.basket as EvmBasket;
  const order = decodeOrder(basket.order);
  if (order.deadline * BigInt(1000) < BigInt(Date.now())) throw new BridgeRouterError('It is too late to buy at the agreed prices. Take the money back and buy again.');
  const { client } = evm(basket.network);
  try {
    await client.simulateContract({ address: arrivalOn(basket.network), abi: BAG_ARRIVAL_ABI, functionName: 'execute', args: [order], account: order.owner });
  } catch {
    // It may have been bought meanwhile. Otherwise the prices are still worse than agreed.
    if ((await purchaseOf(basket, null).catch(() => null)) === 'held') throw new BridgeRouterError('The prices are still worse than what you agreed to. Nothing was sent. Try again later, or take the money back.');
    return deps.settle(transfer, basket, null);
  }
  deps.step(`Buying on ${nameOf(basket.network)}: confirm in your wallet…`);
  const { hash, mined } = await deps.send(orderCall(basket, 'Buy the basket', encodeFunctionData({ abi: BAG_ARRIVAL_ABI, functionName: 'execute', args: [order] })));
  await mined;
  return deps.settle(transfer, basket, hash);
}

/** Sends the money of a held basket to its owner, on the Bag's network. */
export async function takeBack(deps: TransferDeps, transfer: Transfer): Promise<TransferEnd> {
  const basket = transfer.basket as EvmBasket;
  const order = decodeOrder(basket.order);
  deps.step(`Taking the money back on ${nameOf(basket.network)}: confirm in your wallet…`);
  const { hash, mined } = await deps.send(orderCall(basket, 'Take the money back', encodeFunctionData({ abi: BAG_ARRIVAL_ABI, functionName: 'refund', args: [order, order.tokenIn] })));
  await mined;
  deps.save(null);
  return { state: 'returned', network: basket.network, hash };
}
