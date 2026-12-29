import { rpc, scValToNative } from '@stellar/stellar-sdk';
import { BagError, orderFromBytes, type ArrivalOrder } from '@bagprotocol/stellar';
import { STELLAR } from '@/lib/config/stellar';
import { SOURCES, findArrival, type Source } from '@/stellar/app/src/cross-pay';
import { bagClient } from './client';

// Orders for BAG Arrival on Stellar: a basket paid from another network (docs/BAG_ARRIVAL.md).

/** Buying is possible this long after the order was made. Afterwards the money can only go to its owner. */
export const ORDER_SECONDS = 7_200;
const LEDGER_SECONDS = 5;

export type PaidOn = Source;
export const isPaidOn = (v: unknown): v is PaidOn => typeof v === 'string' && Object.hasOwn(SOURCES, v);

export type Outcome = { state: 'bought' | 'returned'; hash: string };
export type Delivery = Outcome | { state: 'bought'; hash: null } | { state: 'held' } | { state: 'pending' };

export const orderFromHex = (hex: string): ArrivalOrder => orderFromBytes(Uint8Array.from(hex.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16)));
export const waitingFor = (order: ArrivalOrder): Promise<bigint> => bagClient.balance(order.tokenIn, bagClient.orderAddress(order));
export const failedOnChain = (error: unknown): boolean => error instanceof BagError && (error.code === 'SIMULATION_FAILED' || error.code === 'TRANSACTION_FAILED');

/** How an order ended, from what the contract recorded. Null while it has not, or when the network forgot (about a week). */
export async function outcomeOf(order: ArrivalOrder, server = new rpc.Server(STELLAR.rpcUrl)): Promise<Outcome | null> {
  const vault = bagClient.orderAddress(order);
  const [{ sequence }, { oldestLedger }] = await Promise.all([server.getLatestLedger(), server.getHealth()]);
  const age = Math.max(0, Date.now() / 1000 - (order.deadline - ORDER_SECONDS));
  let startLedger = Math.max(oldestLedger + 10, sequence - Math.ceil(age / LEDGER_SECONDS) - 60);
  // One request looks through about 10,000 ledgers.
  for (; startLedger <= sequence; startLedger += 10_000) {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const filters = [{ type: 'contract' as const, contractIds: [STELLAR.arrival] }];
      const found = await server.getEvents(cursor ? { cursor, filters, limit: 200 } : { startLedger, filters, limit: 200 });
      for (const event of found.events) {
        const data = scValToNative(event.value) as { vault?: string };
        if (data?.vault !== vault) continue;
        return { state: scValToNative(event.topic[0]) === 'executed' ? 'bought' : 'returned', hash: event.txHash };
      }
      if (found.events.length < 200) break;
      cursor = found.cursor;
    }
  }
  return null;
}

export { findArrival };
