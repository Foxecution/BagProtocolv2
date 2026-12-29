import type { PublicClient } from 'viem';
import { aaveReserve } from '@/lib/lending/aave-markets';
import { readBalancesAtBlock } from '@/lib/server/wallet-balances';

export interface HeldBalance {
  /** The token itself, in the wallet: what can be sold or moved right now. */
  walletRaw: bigint;
  /** The same token deposited in Aave (the wallet's aTokens, redeemable 1:1). */
  depositedRaw: bigint;
}

/** Aave rounds against the depositor by a unit or so per deposit. That is not a token leaving the wallet. */
const ROUNDING_UNITS = BigInt(10);

/** Wallet plus Aave, for comparing with what BAG tracks: rounding of a deposit never reads as a shortfall. */
export const heldRaw = (h: HeldBalance): bigint => h.walletRaw + (h.depositedRaw > BigInt(0) ? h.depositedRaw + ROUNDING_UNITS : BigInt(0));

/**
 * What a wallet holds of each asset, counting tokens it put into Aave. Without this a deposit looks exactly like
 * tokens leaving the wallet, and reconciliation would book it as an outflow. Null when either balance is unreadable.
 */
export async function readHeldBalancesAtBlock(client: PublicClient, chain: string, owner: string, assets: { address: string }[], blockNumber: bigint): Promise<(HeldBalance | null)[]> {
  const reserves = assets.map((a) => aaveReserve(chain, a.address));
  const aTokens = reserves.flatMap((r) => (r ? [{ address: r.aToken as string }] : []));
  const balances = await readBalancesAtBlock(client, owner, [...assets, ...aTokens], blockNumber);
  let next = assets.length;
  return assets.map((_, i) => {
    const walletRaw = balances[i] ?? null;
    const depositedRaw = reserves[i] ? (balances[next++] ?? null) : BigInt(0);
    return walletRaw === null || depositedRaw === null ? null : { walletRaw, depositedRaw };
  });
}
