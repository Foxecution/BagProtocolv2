import { bytesToHex, type Hex } from 'viem';
import { orderToBytes, type BagQuote, type Signer } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH, parseStellarBagId } from '@/lib/config/stellar';
import { ORDER_SECONDS, failedOnChain, findArrival, orderFromHex, outcomeOf, waitingFor, type Delivery, type PaidOn } from '@/lib/stellar/arrival';
import { bagClient } from '@/lib/stellar/client';
import { collect } from '@/stellar/app/src/cross-pay';
import { STELLAR_USDC } from './assets';
import { post } from './basket';
import { quote as askRouter } from './index';
import { DRIFT_BPS, followTransfer, pay, stillGood, type StellarBasket, type Transfer, type TransferDeps, type TransferEnd } from './transfer';
import { BridgeRouterError, type Asset, type QuoteRequest, type QuoteResult, type RouteOption, type TransferRef } from './types';

// A Bag on Stellar bought with money on Base or Arbitrum. The payment carries the order; once Circle has signed it, BAG
// brings the USDC in and buys the basket, so nothing is signed on Stellar. Without BAG the buyer can do both.

export interface StellarAsk {
  /** "stellar-3". */
  bagId: string;
  from: { network: PaidOn; asset: Asset; amountRaw: string };
  payer: string;
  /** The buyer's Stellar address. */
  owner: string;
}
export interface StellarPlan {
  request: QuoteRequest;
  route: RouteOption;
  basket: StellarBasket;
  /** What the order buys, and at least. */
  quote: BagQuote;
  /** What BAG's test dollar costs in USDC on Stellar: received for all of the USDC. */
  dollars: bigint;
}

/** The price can move while the money travels, so these orders accept 3%. */
const TRAVEL_SLIPPAGE_BPS = 300;
/** The purchase still runs when this much less arrives than planned: 2%. */
const LESS_BPS = BigInt(200);
const BPS = BigInt(10_000);

export interface StellarPlanDeps {
  quote(request: QuoteRequest): Promise<QuoteResult>;
  bag(id: number, amount: bigint): Promise<BagQuote>;
  dollars(amount: bigint): Promise<bigint>;
}
const PLAN: StellarPlanDeps = {
  quote: askRouter,
  bag: (id, amount) => bagClient.quoteBag(id, STELLAR_USDC, amount, { slippageBps: TRAVEL_SLIPPAGE_BPS }),
  dollars: async (amount) => (await bagClient.quoteRoute(STELLAR.venue.address, [STELLAR_USDC, STELLAR_CASH.address], amount)) ?? BigInt(0),
};

/** Null when no bridge takes this payment. */
export async function planStellarBasket(ask: StellarAsk, deps: StellarPlanDeps = PLAN): Promise<StellarPlan | null> {
  const id = parseStellarBagId(ask.bagId);
  if (id === null) throw new BridgeRouterError('This Bag is not on Stellar.');
  const price = async (recipient: string, payload?: Hex) => {
    const request: QuoteRequest = { from: ask.from, to: { network: 'stellar', asset: 'stable' }, sender: ask.payer, recipient, payload };
    // Without a middle network every route is one payment, and only one payment can carry the order.
    return { request, route: (await deps.quote(request)).options.find((o) => o.legs.length === 1) };
  };
  // The order's address depends on what arrives, so the first look asks with an address that receives nothing.
  const first = (await price(STELLAR.arrival)).route;
  if (!first) return null;
  const arrives = BigInt(first.received.minimumRaw);
  const [quote, dollars] = await Promise.all([deps.bag(id, arrives), deps.dollars(arrives)]);
  const order = {
    owner: ask.owner, bagId: id, tokenIn: STELLAR_USDC, minAmountIn: (arrives * (BPS - LESS_BPS)) / BPS,
    routes: quote.positions.map(({ leg, token }) => (leg ? { venue: leg.venue, path: leg.path, minOut: leg.minOut } : { venue: token, path: [], minOut: BigInt(0) })),
    deadline: Math.floor(Date.now() / 1000) + ORDER_SECONDS,
    nonce: crypto.getRandomValues(new Uint8Array(32)),
  };
  const basket: StellarBasket = { bagId: ask.bagId, network: 'stellar', order: bytesToHex(orderToBytes(order)), vault: bagClient.orderAddress(order) };
  const { request, route } = await price(basket.vault, basket.order);
  if (!route) return null;
  if (BigInt(route.received.minimumRaw) < order.minAmountIn) throw new BridgeRouterError('The price moved. Nothing was sent. Look at the new prices first.');
  return { request, route, basket, quote, dollars };
}

/** Plans again at today's prices, pays, and follows it to the end. Stops before paying if it got more expensive. */
export async function startStellarBasket(deps: TransferDeps, ask: StellarAsk, shown: StellarPlan, plan: StellarPlanDeps = PLAN): Promise<TransferEnd> {
  deps.step('Checking the price once more…');
  const now = await planStellarBasket(ask, plan);
  if (!now) throw new BridgeRouterError('This way is not available any more. Nothing was sent.');
  const worse = shown.quote.positions.some(({ token, leg }) => {
    const again = now.quote.positions.find((p) => p.token === token);
    return !again || (leg && (again.leg?.expectedOut ?? BigInt(0)) < leg.minOut);
  });
  if (worse) throw new BridgeRouterError('The prices on Stellar moved. Nothing was sent. Look at the new prices first.');
  const route = stillGood([now.route], shown.route);
  const sent = await pay(deps, route.legs[0], { to: now.request.to, recipient: now.request.recipient, acceptedBps: shown.route.costBps + DRIFT_BPS, basket: now.basket });
  return followTransfer(deps, sent);
}

type Steps = Pick<TransferDeps, 'save' | 'step' | 'sleep' | 'cancelled'>;
export interface StellarSide {
  /** BAG brings the money in and buys. Throws when it cannot right now. */
  deliver(ref: TransferRef): Promise<Delivery>;
  /** The same from the buyer's own wallet. */
  collect(ref: TransferRef, refund: boolean, step: (text: string) => void): Promise<{ hash: string; received: bigint[] | null }>;
  outcome(order: Hex): Promise<{ state: 'bought' | 'returned'; hash: string } | null>;
  /** The money still waits for the purchase. */
  waits(order: Hex): Promise<boolean>;
}

export const stellarSide = (signer: () => Signer | null): StellarSide => ({
  deliver: (ref) => post<Delivery>('/api/stellar/deliver', { source: ref.from, hash: ref.sourceTxHash }),
  async collect(ref, refund, step) {
    const wallet = signer();
    if (!wallet) throw new BridgeRouterError('Connect your Stellar wallet to go on. Your money is safe.');
    const arrived = await findArrival(bagClient, { source: ref.from as PaidOn, hash: ref.sourceTxHash });
    if (!arrived) throw new BridgeRouterError('The payment is still on its way. Try again in a minute.');
    // It can only be paid out in USDC, which an account has to be able to hold.
    if (refund) {
      await bagClient.balance(STELLAR_USDC, arrived.order.owner).catch(() => {
        throw new BridgeRouterError('Add USDC (testnet) to your Stellar wallet first, then take the money back. It stays safe until then.');
      });
    }
    return collect(bagClient, arrived, wallet, refund, step);
  },
  outcome: (order) => outcomeOf(orderFromHex(order)),
  waits: async (hex) => {
    const order = orderFromHex(hex);
    return (await waitingFor(order)) >= order.minAmountIn;
  },
});

const refOf = (transfer: Transfer): TransferRef => {
  if (!('ref' in transfer.at)) throw new BridgeRouterError('This purchase has no payment.');
  return transfer.at.ref;
};

const DELIVERY_TRIES = 5;

/** Circle has signed the payment. Has BAG bring it in and buy the basket, and asks the buyer's wallet only if BAG cannot. */
export async function settleStellarBasket(deps: Steps, transfer: Transfer, basket: StellarBasket, side: StellarSide): Promise<TransferEnd> {
  const ref = refOf(transfer);
  const finish = (state: 'bought' | 'returned', hash: string | null): TransferEnd => {
    deps.save(null);
    return state === 'bought' ? { state, network: 'stellar', hash, note: null } : { state, network: 'stellar', hash };
  };
  const hold = (): TransferEnd => {
    deps.save({ ...transfer, held: true });
    return { state: 'held' };
  };
  deps.step('Paid. BAG is buying the basket on Stellar, usually under half a minute…');
  for (let i = 0; i < DELIVERY_TRIES && !deps.cancelled(); i++) {
    if (i > 0) await deps.sleep(4_000);
    try {
      const now = await side.deliver(ref);
      if (now.state === 'held') return hold();
      if (now.state !== 'pending') return finish(now.state, now.hash);
    } catch (error) {
      // 503: BAG has no key for it. 400: it will not take this one. Asking again changes neither.
      const { status = 0 } = error as { status?: number };
      if (status === 503 || status === 400) break;
    }
  }
  if (deps.cancelled()) throw new BridgeRouterError('Stopped. The purchase is saved here: press Continue.');
  // A lost answer looks the same as no answer.
  const already = await side.outcome(basket.order).catch(() => null);
  if (already) return finish(already.state, already.hash);
  deps.step('BAG could not finish it just now, so your Stellar wallet is asked…');
  try {
    const { hash, received } = await side.collect(ref, false, deps.step);
    return finish(received ? 'bought' : 'returned', hash);
  } catch (error) {
    if (failedOnChain((error as Error).cause) && (await side.waits(basket.order).catch(() => false))) return hold();
    throw error;
  }
}

/** Tries a held basket again, at the prices the buyer agreed to when paying. After two hours the money goes back. */
export async function retryStellarBasket(deps: Steps, transfer: Transfer, side: StellarSide): Promise<TransferEnd> {
  const end = await settleStellarBasket(deps, transfer, transfer.basket as StellarBasket, side);
  if (end.state === 'held') throw new BridgeRouterError('The prices are still worse than what you agreed to. Nothing was bought. Try again later, or take the money back.');
  return end;
}

/** Sends the money of a held basket to its owner. */
export async function takeBackStellar(deps: Steps, transfer: Transfer, side: StellarSide): Promise<TransferEnd> {
  const { hash } = await side.collect(refOf(transfer), true, deps.step);
  deps.save(null);
  return { state: 'returned', network: 'stellar', hash };
}
