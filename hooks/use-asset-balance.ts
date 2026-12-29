'use client';

import type { Asset, NetworkId } from '@/lib/bridge-router';
import { STELLAR_USDC, assetAddress, assetDecimals } from '@/lib/bridge-router/assets';
import { usableBalanceRaw, useNativeGasReserve, usePaymentBalance } from '@/hooks/use-payment-balance';
import { useStellarBalances } from '@/lib/stellar/use-balances';

const NONE: string[] = [];
const USDC = [STELLAR_USDC];

/** What the user holds of one of the router's assets, and how much of it can be sent. Null while it is not known. */
export function useAssetBalance(network: NetworkId, asset: Asset, evmAddress: string | null, stellarAddress: string | undefined) {
  const stellar = network === 'stellar';
  const evmBalance = usePaymentBalance(stellar ? null : { chain: network, address: assetAddress(network, asset), decimals: assetDecimals(network, asset) }, evmAddress);
  const reserve = useNativeGasReserve(stellar ? null : network, asset === 'eth');
  const { balances, refresh } = useStellarBalances(stellar ? stellarAddress : undefined, stellar ? USDC : NONE);
  if (stellar) {
    const raw = balances.get(STELLAR_USDC) ?? null;
    return { raw, usable: raw, refetch: () => void refresh() };
  }
  const raw = evmBalance.balanceRaw;
  const usable = raw === null || (asset === 'eth' && reserve === null) ? null : usableBalanceRaw(raw, asset === 'eth', reserve ?? BigInt(0));
  return { raw, usable, refetch: evmBalance.refetch };
}
