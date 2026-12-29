import type { Hex } from 'viem';

export type NetworkId = 'base' | 'arbitrum' | 'robinhood' | 'stellar';
/** What can be moved: the network's dollar (USDC, or USDG on Robinhood Chain) or ETH. */
export type Asset = 'stable' | 'eth';
export type CarrierId = 'cctp' | 'cctp-delivered' | 'across' | 'layerzero';

/** One thing to sign. On Stellar each operation is its own transaction. */
export type Call =
  | { kind: 'evm'; network: NetworkId; label: string; to: Hex; data: Hex; value: string }
  | { kind: 'stellar'; network: 'stellar'; label: string; operationXdr: string };

export interface QuoteRequest {
  /** `amountRaw` is in the token's own units: USDC has 7 decimals on Stellar and 6 elsewhere, ETH 18. */
  from: { network: NetworkId; asset: Asset; amountRaw: string };
  to: { network: NetworkId; asset: Asset };
  sender: string;
  recipient: string;
  /** The user's own 0x… address. Allows routes through a middle network, where the money rests in between. */
  middle?: Hex;
  /** Travels with the payment and can be read back from its hash, for example an order for BagArrival. */
  payload?: Hex;
  /** `payload` is an order for BagArrival and `recipient` its address. Adds routes that also buy the basket on arrival. */
  basket?: boolean;
  /** Also return routes that lose `MAX_COST_BPS` or more. */
  allowExpensive?: boolean;
}

export interface Leg {
  carrier: CarrierId;
  bridge: string;
  /** Whom this leg relies on besides BAG and the two networks. */
  party: string;
  from: NetworkId;
  to: NetworkId;
  sent: { asset: Asset; amountRaw: string };
  received: { asset: Asset; amountRaw: string; minimumRaw: string };
  seconds: number;
  /** Someone has to send one more transaction on arrival; `status` returns it. Anyone may send it. */
  needsClaim: boolean;
  /** The basket is bought on arrival, with nothing left to sign. */
  buysBasket: boolean;
  /** Unix seconds. After this the last call has to be quoted again; approvals stay good. */
  expiresAt?: number;
  calls: Call[];
}

export interface RouteOption {
  id: string;
  /** One, or two when the route rests on a middle network. Quote the second again once the first has arrived. */
  legs: Leg[];
  received: { asset: Asset; amountRaw: string; minimumRaw: string };
  /** What `received` is worth in the asset that was asked for, network fees taken off. */
  valueRaw: string;
  /** Everything lost on the way, network fees included: 100 is 1%. */
  costBps: number;
  gasWei: string;
  seconds: number;
  signatures: number;
  warnings: string[];
}

export interface QuoteResult {
  /** Best first. */
  options: RouteOption[];
  /** Why the other ways are not offered. */
  unavailable: { bridge: string; from: NetworkId; to: NetworkId; reason: string }[];
}

export interface TransferRef {
  carrier: CarrierId;
  from: NetworkId;
  to: NetworkId;
  sourceTxHash: string;
}

export type TransferStatus =
  | { state: 'pending' }
  | { state: 'needsClaim'; claim: Call; amountRaw: string; asset: Asset; payload: Hex }
  | { state: 'arrived'; amountRaw: string; asset: Asset; destinationTxHash: string | null; payload: Hex }
  | { state: 'refunded'; refundTxHash: string | null }
  | { state: 'failed'; reason: string };

/** What a bridge is asked: the same asset leaves and arrives. */
export interface CarrierRequest {
  from: NetworkId;
  to: NetworkId;
  asset: Asset;
  amount: bigint;
  sender: string;
  recipient: string;
  payload: Hex;
  basket: boolean;
}

export interface CarrierQuote {
  received: bigint;
  minimum: bigint;
  seconds: number;
  needsClaim: boolean;
  calls: Call[];
  warnings: string[];
  buysBasket?: boolean;
  expiresAt?: number;
}

/** A bridge. To add one, implement this and list it in CARRIERS. */
export interface Carrier {
  id: CarrierId;
  bridge: string;
  party: string;
  /** Null when it serves this way, otherwise the reason it does not. */
  refuses(from: NetworkId, to: NetworkId, asset: Asset, basket: boolean): string | null;
  /** Throws a BridgeRouterError when this amount cannot be moved. */
  quote(request: CarrierRequest): Promise<CarrierQuote>;
  status(ref: TransferRef): Promise<TransferStatus>;
}

export class BridgeRouterError extends Error {}
