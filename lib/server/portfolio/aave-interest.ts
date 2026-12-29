import type { SupabaseClient } from '@supabase/supabase-js';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { formatDec, mulDiv, parseDec, rawToDecimalString } from '@/lib/domain/basket-protocol/accounting/decimal';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { getAavePosition } from '@/lib/server/aave-zap';
import { getDisplayPriceProvider } from '@/lib/server/price-provider';
import type { ChainId } from '@/types/basket-protocol';

// Interest each Bag earned in Aave, in USD. Only Bags with a recorded deposit are read from the chain; a deposit made
// on Aave's own site alone is not on record, so its interest is not claimed here.

/** The table does not exist until migration 0061 has run: nobody can have deposited through BAG. */
const NO_TABLE = new Set(['42P01', 'PGRST205']);
const PAGE = 1000;

/** Bag ids with a recorded deposit; null when that could not be read. */
async function bagsWithDeposits(admin: SupabaseClient, userId: string): Promise<Set<string> | null> {
  const ids = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin.from('aave_flows').select('bag_id').eq('user_id', userId).order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) return NO_TABLE.has(error.code) ? new Set() : null;
    const rows = (data ?? []) as { bag_id: string }[];
    rows.forEach((r) => ids.add(r.bag_id));
    if (rows.length < PAGE) return ids;
  }
}

/** Returns a reader: "0" for a Bag never deposited, null when its interest is not known right now. */
export async function loadAaveInterest(admin: SupabaseClient, user: { userId: string; walletAddress: string }) {
  const deposited = await bagsWithDeposits(admin, user.userId).catch(() => null);
  return async (bag: { id: string; chain: ChainId }): Promise<string | null> => {
    if (!aaveMarket(bag.chain)) return '0';
    if (deposited === null) return null;
    if (!deposited.has(bag.id)) return '0';
    try {
      const assets = await getAavePosition(admin, getChainPublicClient, user, bag);
      const parts = await Promise.all(
        assets.map(async (a) => {
          if (a.earnedRaw === null) throw new Error('interest unknown');
          if (a.earnedRaw === '0') return BigInt(0);
          const { price } = await getDisplayPriceProvider().getPrice({ chain: bag.chain, address: a.address });
          return mulDiv(parseDec(rawToDecimalString(a.earnedRaw, a.decimals)), parseDec(price), parseDec('1'));
        })
      );
      return formatDec(parts.reduce((s, p) => s + p, BigInt(0)));
    } catch {
      return null;
    }
  };
}
