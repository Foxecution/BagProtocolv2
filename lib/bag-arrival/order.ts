import { decodeAbiParameters, encodeAbiParameters, type Hex } from 'viem';
import { findRoutes, type RouteSearch } from '../bag-composer/router';

// Orders for BagArrival (contracts/arrival/BagArrival.sol): a basket bought with money that arrives from another chain.
// Every order has its own address there. The order itself is part of the payment (the hook data of a CCTP burn, or
// BagCourier's log), so the payment's hash is enough to find it again and no database is involved.

const HOPS = {
  name: 'hops',
  type: 'tuple[]',
  components: [
    { name: 'venue', type: 'uint8' },
    { name: 'nativeEth', type: 'bool' },
    { name: 'tokenOut', type: 'address' },
    { name: 'fee', type: 'uint24' },
    { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' },
  ],
} as const;

const ORDER = {
  name: 'order',
  type: 'tuple',
  components: [
    { name: 'owner', type: 'address' },
    { name: 'tokenIn', type: 'address' },
    { name: 'minAmountIn', type: 'uint256' },
    { name: 'shares', type: 'tuple[]', components: [{ name: 'bps', type: 'uint256' }, { name: 'tokenOut', type: 'address' }, { name: 'minOut', type: 'uint256' }, HOPS] },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export const BAG_ARRIVAL_ABI = [
  { type: 'function', name: 'composer', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'addressOf', stateMutability: 'view', inputs: [ORDER], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'execute', stateMutability: 'nonpayable', inputs: [ORDER], outputs: [] },
  { type: 'function', name: 'refund', stateMutability: 'nonpayable', inputs: [ORDER, { name: 'token', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'event', name: 'Executed', inputs: [{ name: 'owner', type: 'address', indexed: true }, { name: 'vault', type: 'address', indexed: true }] },
  { type: 'error', name: 'Expired', inputs: [] },
  { type: 'error', name: 'NotArrived', inputs: [{ name: 'balance', type: 'uint256' }, { name: 'required', type: 'uint256' }] },
  { type: 'error', name: 'NothingToRefund', inputs: [] },
  { type: 'error', name: 'OnlyOwnerBeforeDeadline', inputs: [] },
] as const;

const LEG = {
  name: 'leg',
  type: 'tuple',
  components: [{ name: 'tokenIn', type: 'address' }, { name: 'amountIn', type: 'uint256' }, { name: 'tokenOut', type: 'address' }, { name: 'minOut', type: 'uint256' }, HOPS],
} as const;
const DELIVERY = [
  { name: 'dstEid', type: 'uint32' },
  { name: 'courier', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'amount', type: 'uint128' },
  { name: 'order', type: 'bytes' },
] as const;

/** contracts/arrival/BagCourier.sol: ETH to an order's address through LayerZero, where Circle's CCTP does not reach. */
export const BAG_COURIER_ABI = [
  { type: 'function', name: 'quote', stateMutability: 'view', inputs: DELIVERY, outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'sendNative', stateMutability: 'payable', inputs: DELIVERY, outputs: [] },
  { type: 'function', name: 'sendToken', stateMutability: 'payable', inputs: [...DELIVERY, LEG, { name: 'deadline', type: 'uint256' }], outputs: [] },
  { type: 'event', name: 'Sent', inputs: [
    { name: 'payer', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'guid', type: 'bytes32', indexed: true },
    { name: 'dstEid', type: 'uint32', indexed: false },
    { name: 'amount', type: 'uint256', indexed: false },
    { name: 'order', type: 'bytes', indexed: false },
  ] },
  { type: 'error', name: 'NotEnough', inputs: [{ name: 'available', type: 'uint256' }, { name: 'required', type: 'uint256' }] },
] as const;

export interface ArrivalShare {
  bps: bigint;
  tokenOut: Hex;
  minOut: bigint;
  hops: readonly { venue: number; nativeEth: boolean; tokenOut: Hex; fee: number; tickSpacing: number; hooks: Hex }[];
}

export interface ArrivalOrder {
  owner: Hex;
  tokenIn: Hex;
  minAmountIn: bigint;
  shares: readonly ArrivalShare[];
  deadline: bigint;
  nonce: Hex;
}

export const encodeOrder = (order: ArrivalOrder): Hex => encodeAbiParameters([ORDER], [order]);
export const decodeOrder = (data: Hex): ArrivalOrder => decodeAbiParameters([ORDER], data)[0];

const BPS = BigInt(10_000);

/**
 * Routes and minimums for spending at least `amountIn` on `basket`. One route per asset, because a share has one
 * route. An asset that is the arriving token itself is kept and needs no swap.
 */
export async function planShares(search: RouteSearch, tokenIn: Hex, amountIn: bigint, basket: readonly { address: Hex; weightBps: number }[], slippageBps: number): Promise<ArrivalShare[]> {
  if (basket.reduce((sum, a) => sum + a.weightBps, 0) !== 10_000 || basket.some((a) => !Number.isInteger(a.weightBps) || a.weightBps <= 0)) throw new Error('The weights must add up to 100%.');
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error('Invalid slippage.');
  const isInput = (token: Hex) => token.toLowerCase() === tokenIn.toLowerCase();
  const swaps = basket.filter((a) => !isInput(a.address));
  if (swaps.length === 0) throw new Error('This basket needs no purchase.');
  const plans = await findRoutes({ ...search, maxParts: 1 }, swaps.map((a) => ({ tokenIn, tokenOut: a.address, amountIn: (amountIn * BigInt(a.weightBps)) / BPS })));
  return basket.map((a) => {
    const bps = BigInt(a.weightBps);
    if (isInput(a.address)) return { bps, tokenOut: a.address, minOut: BigInt(0), hops: [] };
    const plan = plans[swaps.indexOf(a)];
    const minOut = plan ? (plan.amountOut * (BPS - BigInt(slippageBps))) / BPS : BigInt(0);
    if (!plan || minOut === BigInt(0)) throw new Error(`No route to ${a.address}.`);
    return { bps, tokenOut: a.address, minOut, hops: plan.parts[0].hops };
  });
}
