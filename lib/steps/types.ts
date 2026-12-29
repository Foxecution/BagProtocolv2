import type { Hex } from 'viem';
import type { Asset, NetworkId, TransferRef } from '../bridge-router/types';

export type { Asset, NetworkId };

/** One block. Each spends what the one before produced; nothing outside this list can be run. */
export type Step =
  /** All the money becomes `token` (the zero address or WETH is ETH). */
  | { kind: 'SWAP'; token: Hex; symbol: string }
  /** A basket, to the user. `shareBps` of the money at hand; left out, all of it. */
  | { kind: 'BUY'; tokens: { address: Hex; symbol: string; weightBps: number }[]; shareBps?: number }
  /** A deposit on Aave, in the user's name. */
  | { kind: 'LEND'; shareBps?: number }
  /** A deposit in one of BAG's listed vaults, in the user's name. */
  | { kind: 'VAULT'; vault: Hex; shareBps?: number }
  /** All the money goes to the user's own address on another network, as `asset`. */
  | { kind: 'BRIDGE'; to: NetworkId; asset: Asset };

export interface Money {
  network: NetworkId;
  /** The zero address is ETH. On Stellar only the stablecoin moves, and `token` is 'stable'. */
  token: string;
  amount: bigint;
}

export interface Transfer extends TransferRef {
  bridge: string;
  sent: Money;
  startedAt: number;
}

export interface StepCall {
  to: Hex;
  data: Hex;
  value: bigint;
  /** What the wallet is about to do, for the screen. */
  label: string;
}

export class StepsError extends Error {}
