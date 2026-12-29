import type { SupabaseClient } from '@supabase/supabase-js';
import type { BagRecord, BagVersionRecord, CanonicalAsset } from '@/types/basket-protocol';
import { BAG_CHAINS, isBagChain, type BagChain } from '@/lib/config/chains';
import { assetIdentityKey, NATIVE_ASSET_ADDRESS } from '@/lib/domain/basket-protocol/asset-identity';
import { isNativePaymentChain } from '@/lib/payments/native-payment';
import { loadRecipeAssets } from '@/lib/server/bag-asset-context';
import { getBagVersionsByIds, getCurrentBagVersion, listBags } from '@/lib/server/bag-repo';
import { loadPublicStrategy } from '@/lib/server/strategy-api';
import { ApiError, type ApiBasket, type ApiBasketList, type ApiToken } from './types';

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;

/** The chain's settlement stablecoin, then its native coin where native payments are on. */
export function payTokensFor(chain: BagChain): ApiToken[] {
  const cfg = BAG_CHAINS[chain];
  const stable = { address: cfg.sweepOutputToken.address, symbol: cfg.sweepOutputToken.symbol, decimals: cfg.sweepOutputToken.decimals, native: false };
  if (!isNativePaymentChain(chain)) return [stable];
  return [stable, { address: NATIVE_ASSET_ADDRESS, symbol: cfg.nativeCurrency.symbol, decimals: cfg.nativeCurrency.decimals, native: true }];
}

/** The fee a sale would owe: the locked one once outside investors hold the Bag, the declared one before. */
export function effectiveFeeBps(bag: BagRecord, version: BagVersionRecord): number {
  return bag.performanceFeeBpsLocked ?? version.recipe.performanceFeeBps ?? 0;
}

function toApiBasket(bag: BagRecord, version: BagVersionRecord, chain: BagChain, assetsByKey: Map<string, CanonicalAsset>): ApiBasket {
  return {
    id: bag.id,
    name: bag.name,
    symbol: bag.symbol,
    description: bag.description,
    chain,
    chainId: BAG_CHAINS[chain].chainId,
    version: version.version,
    createdAt: bag.createdAt,
    assets: version.recipe.assets.map((a) => ({
      address: a.address,
      symbol: a.symbol,
      decimals: a.decimals,
      weightBps: a.weightBps,
      logoUrl: assetsByKey.get(assetIdentityKey({ chain: a.chain, address: a.address }))?.logoUrl ?? null,
    })),
    minInvestmentUsd: version.recipe.minInvestment,
    performanceFeeBps: effectiveFeeBps(bag, version),
    payTokens: payTokensFor(chain),
    definitionUrl: `/api/strategies/${bag.id}/versions/${version.version}`,
  };
}

export async function listApiBaskets(admin: SupabaseClient, options: { chain?: BagChain; limit: number; cursor?: string }): Promise<ApiBasketList> {
  const rows = await listBags(admin, { status: 'ACTIVE', limit: options.limit + 1, ...(options.chain ? { chain: options.chain } : {}), ...(options.cursor ? { createdBefore: options.cursor } : {}) });
  const page = rows.slice(0, options.limit);
  const versions = await getBagVersionsByIds(admin, page.flatMap((b) => (b.currentVersionId ? [b.currentVersionId] : [])));
  const assets = await loadRecipeAssets(admin, [...versions.values()]);
  const baskets = page.flatMap((bag) => {
    const version = bag.currentVersionId ? versions.get(bag.currentVersionId) : undefined;
    return bag.status === 'ACTIVE' && version && isBagChain(bag.chain) ? [toApiBasket(bag, version, bag.chain, assets)] : [];
  });
  return { baskets, nextCursor: rows.length > options.limit ? page[page.length - 1].createdAt : null };
}

/** A public basket on a chain BAG trades on. Drafts, archived and unknown ids all read as NOT_FOUND. */
export async function loadBasket(admin: SupabaseClient, id: string): Promise<{ bag: BagRecord; version: BagVersionRecord; chain: BagChain }> {
  const bag = await loadPublicStrategy(admin, id);
  const version = bag ? await getCurrentBagVersion(admin, bag.id) : null;
  if (!bag || !version || !isBagChain(bag.chain)) throw new ApiError('NOT_FOUND', 'Basket not found.');
  return { bag, version, chain: bag.chain };
}

export async function getApiBasket(admin: SupabaseClient, id: string): Promise<ApiBasket> {
  const { bag, version, chain } = await loadBasket(admin, id);
  return toApiBasket(bag, version, chain, await loadRecipeAssets(admin, [version]));
}
