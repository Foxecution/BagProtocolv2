import type { Hex } from 'viem';
import { nameOf, type EvmId } from './networks';
import { BridgeRouterError, type Asset, type Call, type Leg, type NetworkId, type QuoteRequest, type QuoteResult, type RouteOption, type TransferRef, type TransferStatus } from './types';

// Carries a chosen route out: signs, waits, claims, and goes on from a middle network. Where the money is gets saved
// the moment a payment is sent, so a closed tab never loses track of it. No wallet code here (./wallets.ts).

export interface Transfer {
  to: { network: NetworkId; asset: Asset };
  recipient: string;
  /** The user's own address on a middle network. */
  middle?: Hex;
  /** On the way over a bridge, or resting at the user's own address on a middle network. */
  at: { ref: TransferRef } | { rest: { network: NetworkId; asset: Asset; amountRaw: string } };
  /** What the user agreed to lose, in 1/100 of a percent. A later step may not cost more than this. */
  acceptedBps: number;
  /** The payment buys this basket on arrival (./basket.ts). */
  basket?: BasketOrder;
  /** The money is there, but the basket could not be bought. Its owner decides: try again, or take the money. */
  held?: boolean;
}

/** An order for BagArrival, planned by BAG's server for one Bag. */
export interface EvmBasket {
  bagId: string;
  network: EvmId;
  order: Hex;
  vault: Hex;
}
/** An order for BAG Arrival on Stellar, planned in the browser (./stellar-basket.ts). */
export interface StellarBasket {
  bagId: string;
  network: 'stellar';
  order: Hex;
  vault: string;
}
export type BasketOrder = EvmBasket | StellarBasket;

type Arrived = { state: 'arrived'; asset: Asset; amountRaw: string; hash: string | null };
export type TransferEnd =
  | Arrived
  | { state: 'refunded'; hash: string | null }
  /** `note`: it is in the wallet, but something about BAG's own records needs saying. */
  | { state: 'bought'; network: NetworkId; hash: string | null; note: string | null }
  | { state: 'held' }
  /** The owner took the money of a basket that was not bought. */
  | { state: 'returned'; network: NetworkId; hash: string | null };

export interface TransferDeps {
  quote(request: QuoteRequest): Promise<QuoteResult>;
  status(ref: TransferRef): Promise<TransferStatus>;
  /** Asks the wallet and returns once the transaction is sent. `mined` rejects with a RevertedError if it failed. */
  send(call: Call): Promise<{ hash: string; mined: Promise<void> }>;
  save(transfer: Transfer | null): void;
  step(text: string): void;
  sleep(ms: number): Promise<void>;
  /** The screen is gone: stop asking for signatures and stop polling. */
  cancelled(): boolean;
  /** What happens to a payment for a basket once it has arrived. */
  settle(transfer: Transfer, basket: BasketOrder, hash: string | null): Promise<TransferEnd>;
}

export class RevertedError extends Error {}
/** Not a failure: the screen was closed, or the wait was given up. The transfer is still saved. */
export class StillOnTheWay extends Error {}

const POLL_MS = 5_000;
const MAX_POLLS = 180;
/** How much a route may get more expensive between the quote on screen and the signature. */
export const DRIFT_BPS = 50;

/** The same route at today's price. Refuses one that is gone or got clearly more expensive than what was shown. */
export function stillGood(options: readonly RouteOption[], shown: RouteOption): RouteOption {
  const now = options.find((o) => o.id === shown.id);
  if (!now) throw new BridgeRouterError('This route is not available any more. Nothing was sent. Pick another one.');
  if (now.costBps > shown.costBps + DRIFT_BPS) throw new BridgeRouterError(`This route now costs ${(now.costBps / 100).toFixed(2)}%. Nothing was sent. Look at the new prices first.`);
  return now;
}

const stopIfCancelled = (deps: TransferDeps) => {
  if (deps.cancelled()) throw new StillOnTheWay('Stopped.');
};

/**
 * Signs a leg's transactions in order. The last one is the payment; its hash is saved before anything else happens.
 * `again` prices the leg once more right before the payment.
 */
export async function pay(deps: TransferDeps, leg: Leg, transfer: Omit<Transfer, 'at'>, again?: () => Promise<Leg>): Promise<Transfer> {
  const count = leg.calls.length;
  for (let i = 0; i < count; i++) {
    stopIfCancelled(deps);
    // The price is only good for a minute or two, and approving can take longer. The approval itself stays good.
    if (again && i > 0 && i === count - 1) {
      deps.step('Checking the price once more…');
      leg = await again();
    }
    const call = leg.calls[i];
    deps.step(`${call.label} on ${nameOf(call.network)}: confirm in your wallet (${i + 1} of ${count})…`);
    const { hash, mined } = await deps.send(call);
    if (i < count - 1) {
      await mined;
      continue;
    }
    const sent: Transfer = { ...transfer, at: { ref: { carrier: leg.carrier, from: leg.from, to: leg.to, sourceTxHash: hash } } };
    deps.save(sent);
    try {
      await mined;
    } catch (error) {
      // Only a payment that surely failed is forgotten. One that just could not be watched may still go through.
      if (error instanceof RevertedError) {
        deps.save(null);
        throw error;
      }
    }
    return sent;
  }
  throw new BridgeRouterError('This route has nothing to sign.');
}

/** Asks for the price once more, then pays. Refuses a route that is gone or got clearly more expensive. */
export async function startTransfer(deps: TransferDeps, request: QuoteRequest, shown: RouteOption): Promise<TransferEnd> {
  deps.step('Checking the price once more…');
  const { options } = await deps.quote(request);
  const now = stillGood(options, shown);
  const sent = await pay(deps, now.legs[0], { to: request.to, recipient: request.recipient, middle: request.middle, acceptedBps: shown.costBps + DRIFT_BPS });
  return followTransfer(deps, sent);
}

/** Takes a transfer from wherever it is to the end. Also what "continue" does after a reload. */
export async function followTransfer(deps: TransferDeps, start: Transfer): Promise<TransferEnd> {
  let transfer = start;
  for (;;) {
    if ('rest' in transfer.at) {
      const { rest } = transfer.at;
      const { options } = await deps.quote({ from: rest, to: transfer.to, sender: transfer.middle!, recipient: transfer.recipient, allowExpensive: true });
      const next = options.find((o) => o.legs.length === 1 && o.costBps <= transfer.acceptedBps);
      if (!next) throw new BridgeRouterError(`The way on is too expensive right now. Your money is at your own address on ${nameOf(rest.network)}; try again later or use it there.`);
      transfer = await pay(deps, next.legs[0], transfer);
      continue;
    }
    const { ref } = transfer.at;
    const end = await arrive(deps, ref, transfer.basket?.network === 'stellar');
    if (end.state === 'arrived' && transfer.basket) return deps.settle(transfer, transfer.basket, end.hash);
    if (end.state === 'refunded' || ref.to === transfer.to.network) {
      deps.save(null);
      return end;
    }
    // ETH that rests also has to pay for its own next step.
    const amountRaw = end.asset === 'eth' ? `${(BigInt(end.amountRaw) * BigInt(98)) / BigInt(100)}` : end.amountRaw;
    transfer = { ...transfer, at: { rest: { network: ref.to, asset: end.asset, amountRaw } } };
    deps.save(transfer);
  }
}

/** `delivered`: BAG brings it in together with the purchase, so there is nothing to claim here. */
async function arrive(deps: TransferDeps, ref: TransferRef, delivered: boolean): Promise<Arrived | { state: 'refunded'; hash: string | null }> {
  for (let i = 0; i < MAX_POLLS; i++) {
    stopIfCancelled(deps);
    deps.step(`On the way to ${nameOf(ref.to)}. You can close this and continue later under Swap, Move money.`);
    // A service that does not answer once is asked again.
    const now = await deps.status(ref).catch((): TransferStatus => ({ state: 'pending' }));
    if (now.state === 'arrived') return { state: 'arrived', asset: now.asset, amountRaw: now.amountRaw, hash: now.destinationTxHash };
    if (now.state === 'refunded') return { state: 'refunded', hash: now.refundTxHash };
    if (now.state === 'failed') throw new BridgeRouterError(now.reason);
    if (now.state === 'needsClaim' && delivered) return { state: 'arrived', asset: now.asset, amountRaw: now.amountRaw, hash: null };
    if (now.state === 'needsClaim') {
      stopIfCancelled(deps);
      deps.step(`It is there. ${now.claim.label} on ${nameOf(ref.to)}: confirm in your wallet…`);
      try {
        const { hash, mined } = await deps.send(now.claim);
        await mined;
        return { state: 'arrived', asset: now.asset, amountRaw: now.amountRaw, hash };
      } catch (error) {
        // Anyone may deliver it, so it can have been done by someone else in the meantime.
        const after = await deps.status(ref).catch(() => null);
        if (after?.state === 'arrived') return { state: 'arrived', asset: after.asset, amountRaw: after.amountRaw, hash: after.destinationTxHash };
        throw error;
      }
    }
    await deps.sleep(POLL_MS);
  }
  throw new StillOnTheWay('This takes longer than usual. It is saved here: come back later to Swap, Move money, and press Continue.');
}
