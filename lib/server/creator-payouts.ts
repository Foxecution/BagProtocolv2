import type { SupabaseClient } from '@supabase/supabase-js';
import { getAddress } from 'viem';
import { rawToPlainDecimal } from '@/lib/format';
import { explorerTxUrl } from '@/lib/server/protocol-proof';
import type { RedeemSettlementPlan } from '@/types/redeem-intent';

// -----------------------------------------------------------------------------
// What a creator was paid ON-CHAIN by RedeemSettlement: the performance fee of
// their own Bags and, for a fork's root creator, the royalty taken out of the
// fork's fee. These sales deliberately write no PERFORMANCE_FEE_EARNED activity
// and no creator_reward_settlements row (migration 0054: either would pay the
// creator twice), so the only record is the verified `Settled` / `RoyaltyPaid`
// result on the redeem intent. Amounts are read from it, never recomputed.
// -----------------------------------------------------------------------------

export interface CreatorPayout {
  /** `<intent id>:fee` or `<intent id>:royalty`. */
  id: string;
  type: 'PERFORMANCE_FEE' | 'FORK_ROYALTY';
  /** What reached this wallet, as a decimal string: a fee is net of the royalty paid out of it. */
  amountQuote: string;
  bagId: string;
  createdAt: string;
  txHash: string;
  txUrl: string | null;
}

interface SettledRow {
  id: string;
  bag_id: string;
  output_asset_chain: string;
  output_decimals: number;
  settlement_plan: RedeemSettlementPlan | null;
  executed_at: string | null;
  updated_at: string;
}

const COLUMNS = 'id,bag_id,output_asset_chain,output_decimals,settlement_plan,executed_at,updated_at';
const UINT = /^\d+$/;

function payout(row: SettledRow, type: CreatorPayout['type']): CreatorPayout | null {
  const result = row.settlement_plan?.result;
  if (!result) return null;
  const royalty = String(result.royalty ?? '0');
  const fee = String(result.fee);
  if (!UINT.test(fee) || !UINT.test(royalty)) return null;
  const raw = type === 'FORK_ROYALTY' ? BigInt(royalty) : BigInt(fee) - BigInt(royalty);
  if (raw <= BigInt(0)) return null;
  return {
    id: `${row.id}:${type === 'FORK_ROYALTY' ? 'royalty' : 'fee'}`,
    type,
    amountQuote: rawToPlainDecimal(raw, row.output_decimals),
    bagId: row.bag_id,
    createdAt: row.executed_at ?? row.updated_at,
    txHash: result.txHash,
    txUrl: explorerTxUrl(row.output_asset_chain, result.txHash),
  };
}

/** Every on-chain payout to `wallet`, newest first. `limit` bounds the rows read per payout type. */
export async function getCreatorPayouts(admin: SupabaseClient, wallet: string, limit?: number): Promise<CreatorPayout[]> {
  // The verifier stores both addresses checksummed (settlementResultFromLogs).
  const address = getAddress(wallet);
  const paidTo = (key: 'creator' | 'rootCreator') => {
    const q = admin
      .from('redeem_intents')
      .select(COLUMNS)
      .eq('status', 'COMPLETED')
      .eq(`settlement_plan->result->>${key}`, address)
      .order('updated_at', { ascending: false });
    return limit === undefined ? q : q.limit(limit);
  };
  const [fees, royalties] = await Promise.all([paidTo('creator'), paidTo('rootCreator')]);
  if (fees.error) throw new Error(fees.error.message);
  if (royalties.error) throw new Error(royalties.error.message);
  return [
    ...((fees.data ?? []) as SettledRow[]).map((r) => payout(r, 'PERFORMANCE_FEE')),
    ...((royalties.data ?? []) as SettledRow[]).map((r) => payout(r, 'FORK_ROYALTY')),
  ]
    .filter((p): p is CreatorPayout => p !== null)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
