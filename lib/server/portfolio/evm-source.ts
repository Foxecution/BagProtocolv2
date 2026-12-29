import type { SupabaseClient } from '@supabase/supabase-js';
import { BAG_CHAINS, BAG_CHAINS_LIST, isBagChain, type BagChain } from '@/lib/config/chains';
import { isEvmChainConfigured } from '@/lib/blockchain/evm/config';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { rawToDecimalString } from '@/lib/domain/basket-protocol/accounting/decimal';
import { computePositionPnl, type PositionPnl } from '@/lib/domain/basket-protocol/accounting/position-pnl';
import { listAssets } from '@/lib/server/asset-repo';
import { getBagById } from '@/lib/server/bag-repo';
import { listAllLedgerEventsForPosition, listBagIdsWithSales } from '@/lib/server/ledger-repo';
import { loadAaveInterest } from '@/lib/server/portfolio/aave-interest';
import { assetKey, valueUserPositions, type StrategyPositionValue } from '@/lib/server/position-valuation';
import { getDisplayPriceProvider } from '@/lib/server/price-provider';
import { settleUnsettledPurchasesForUser } from '@/lib/server/purchase-execution';
import type { PortfolioNetwork, PortfolioPart, PortfolioPosition } from '@/lib/portfolio/types';

// -----------------------------------------------------------------------------
// The user's baskets on every EVM chain BAG supports: open ones valued from
// holdings (A4), and fully sold ones, which hold nothing but still have a
// realized result. Cost basis and P&L come from the ledger. Adding an EVM chain
// to BAG_CHAINS is enough for it to appear here.
// -----------------------------------------------------------------------------

export interface PortfolioUser {
  userId: string;
  walletAddress: string;
}

const network = (chain: BagChain, status: PortfolioNetwork['status'] = 'OK', note?: string): PortfolioNetwork => ({
  id: chain,
  name: BAG_CHAINS[chain].name,
  testnet: false,
  status,
  ...(note ? { note } : {}),
});

/** Chains a basket can be published on here; the ones to report when nothing could be read. */
const configuredChains = () => BAG_CHAINS_LIST.filter((c) => isEvmChainConfigured(c));

function openPosition(v: StrategyPositionValue, pnl: PositionPnl | null) {
  const basis = new Map((pnl?.assets ?? []).map((a) => [assetKey(a.chain, a.address), a.costBasisQuote]));
  return {
    closed: false,
    networks: [...new Set(v.assets.map((a) => a.chain))],
    assets: v.assets.map((a) => ({
      network: a.chain,
      address: a.address,
      symbol: a.symbol ?? null,
      quantity: rawToDecimalString(a.trackedRaw, a.decimals),
      price: a.price,
      exposure: a.exposureQuote,
      value: a.effectiveQuote,
      costBasis: basis.get(assetKey(a.chain, a.address)) ?? null,
      state: a.status,
    })),
    exposure: v.strategyExposureQuote,
    value: v.effectivePositionQuote,
    costBasis: pnl?.costBasisQuote ?? null,
  };
}

export async function loadEvmPortfolio(admin: SupabaseClient, user: PortfolioUser): Promise<PortfolioPart> {
  try {
    // A purchase whose window was closed before confirmation is still CONFIRMING: verify it first, so it is included.
    await settleUnsettledPurchasesForUser(admin, user);
    const symbols = new Map((await listAssets(admin)).map((a) => [assetKey(a.chain, a.address), a.symbol]));
    const [values, soldIds] = await Promise.all([
      valueUserPositions(admin, getChainPublicClient, getDisplayPriceProvider(), user, (c, a) => symbols.get(assetKey(c, a))),
      listBagIdsWithSales(admin, user.userId),
    ]);

    const interestOf = await loadAaveInterest(admin, user);
    const positions = await Promise.all(
      [...new Set([...values.keys(), ...soldIds])].map(async (bagId): Promise<PortfolioPosition | null> => {
        const [bag, pnl] = await Promise.all([
          getBagById(admin, bagId),
          listAllLedgerEventsForPosition(admin, user.userId, bagId)
            .then((events) => (events.length > 0 ? computePositionPnl(events) : null))
            .catch(() => null),
        ]);
        if (!bag) return null;
        const held = values.get(bagId);
        const interest = await interestOf(bag);
        return {
          id: bag.id,
          name: bag.name,
          symbol: bag.symbol,
          href: `/dashboard/bag/${bag.id}`,
          testnet: false,
          realizedPnl: pnl?.netRealizedPnlQuote ?? null,
          interest,
          ...(held
            ? openPosition(held, pnl)
            : { closed: true, networks: [bag.chain], assets: [], exposure: null, value: null, costBasis: null }),
        };
      })
    );
    const found = positions.filter((p): p is PortfolioPosition => p !== null);

    const chains = BAG_CHAINS_LIST.filter((c) => isEvmChainConfigured(c) || found.some((p) => p.networks.includes(c)));
    return {
      networks: chains.map((c) => {
        const unreadable = found.some((p) => p.assets.some((a) => a.network === c && a.state === 'UNREADABLE'));
        return network(c, 'OK', unreadable ? 'Some wallet balances could not be read right now.' : undefined);
      }),
      positions: found.filter((p) => p.networks.some(isBagChain)),
      yields: [],
    };
  } catch (err) {
    console.error('portfolio: EVM source failed:', err instanceof Error ? err.message : err);
    return { networks: configuredChains().map((c) => network(c, 'ERROR', 'Your baskets here could not be loaded right now.')), positions: [], yields: [] };
  }
}
