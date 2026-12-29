import { BAG_CHAINS } from '@/lib/config/chains';
import { STELLAR_EXPLORER } from '@/lib/config/stellar';
import { formatRawAmount } from '@/lib/format';
import { NATIVE_ASSET_ADDRESS } from '@/lib/domain/basket-protocol/asset-identity';
import { CHAINS } from '@/packages/stellar-bridge/src/index';
import type { Asset, NetworkId } from './types';

// The router's two assets as this site shows and reads them.

export const assetSymbol = (network: NetworkId, asset: Asset): string => (asset === 'eth' ? 'ETH' : network === 'stellar' ? 'USDC' : BAG_CHAINS[network].sweepOutputToken.symbol);
export const assetDecimals = (network: NetworkId, asset: Asset): number => (asset === 'eth' ? 18 : network === 'stellar' ? 7 : 6);
export const showAsset = (network: NetworkId, asset: Asset, raw: string): string => `${formatRawAmount(raw, assetDecimals(network, asset), { maxFractionDigits: asset === 'eth' ? 6 : 4 })} ${assetSymbol(network, asset)}`;

/** Circle's USDC on Stellar. Not the test dollar baskets are bought with there. */
export const STELLAR_USDC = CHAINS.testnet.stellar.usdc;
export const assetAddress = (network: Exclude<NetworkId, 'stellar'>, asset: Asset): string => (asset === 'eth' ? NATIVE_ASSET_ADDRESS : BAG_CHAINS[network].sweepOutputToken.address);

export const txLink = (network: NetworkId, hash: string): string => `${network === 'stellar' ? STELLAR_EXPLORER : BAG_CHAINS[network].explorerUrl}/tx/${hash}`;
export const showSeconds = (s: number): string => (s < 90 ? `about ${s} seconds` : `about ${Math.round(s / 60)} minutes`);
export const showCost = (bps: number): string => `${(bps / 100).toFixed(2)}%`;
