import { Address, StrKey, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { BagError } from "../types.js";

/** A purchase paid from another chain. Mirrors `Order` in contracts/arrival. */
export interface ArrivalOrder {
  /** Receives the bag, or the money if the purchase does not happen. */
  owner: string;
  bagId: number;
  tokenIn: string;
  /** Amount left after bridge fees. The purchase waits until this much is there. */
  minAmountIn: bigint;
  /** One per asset, in the bag's order. */
  routes: { venue: string; path: string[]; minOut: bigint }[];
  /** Unix seconds. Leave time for the bridge. */
  deadline: number;
  /** 32 random bytes. Keep the whole order: the money can only be reached with it. */
  nonce: Uint8Array;
}

const addr = (v: string) => new Address(v).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields).sort().map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })),
  );

export function orderToScVal(order: ArrivalOrder): xdr.ScVal {
  if (order.nonce.length !== 32) throw new BagError("INVALID_INPUT", "The nonce must be 32 bytes.");
  return struct({
    owner: addr(order.owner),
    bag_id: nativeToScVal(order.bagId, { type: "u32" }),
    token_in: addr(order.tokenIn),
    min_amount_in: i128(order.minAmountIn),
    routes: xdr.ScVal.scvVec(
      order.routes.map((r) => struct({ venue: addr(r.venue), path: xdr.ScVal.scvVec(r.path.map(addr)), min_out: i128(r.minOut) })),
    ),
    deadline: nativeToScVal(BigInt(order.deadline), { type: "u64" }),
    nonce: nativeToScVal(order.nonce, { type: "bytes" }),
  });
}

/**
 * Where to send the money for an order. Computed here and never read from an
 * RPC server, because a lying server could name its own address.
 */
export function arrivalAddress(arrival: string, order: ArrivalOrder, networkPassphrase: string): string {
  const salt = hash(orderToScVal(order).toXDR());
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(new TextEncoder().encode(networkPassphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(arrival).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/** The order as bytes, to travel with the payment. */
export const orderToBytes = (order: ArrivalOrder): Uint8Array => Uint8Array.from(orderToScVal(order).toXDR());

export function orderFromBytes(bytes: Uint8Array): ArrivalOrder {
  let order: ArrivalOrder;
  try {
    const raw = scValToNative(xdr.ScVal.fromXDR(bytes));
    order = {
      owner: raw.owner,
      bagId: raw.bag_id,
      tokenIn: raw.token_in,
      minAmountIn: raw.min_amount_in,
      routes: raw.routes.map((r: { venue: string; path: string[]; min_out: bigint }) => ({ venue: r.venue, path: r.path, minOut: r.min_out })),
      deadline: Number(raw.deadline),
      nonce: Uint8Array.from(raw.nonce),
    };
    // The address depends on every byte, so anything that does not read back identically is refused.
    if (orderToBytes(order).join() === Uint8Array.from(bytes).join()) return order;
  } catch {
    // Falls through to the same error.
  }
  throw new BagError("INVALID_INPUT", "These bytes are not an order.");
}
