import { DEPLOYED_CONTRACTS } from '@/lib/config/robinhood-chain';
import { redeemSettlementAddressFor } from '@/lib/config/settlement';

// -----------------------------------------------------------------------------
// The ONE place that decides how a sale with a performance fee is executed
// (, routing invariant):
//
//   fee > 0  →  RedeemSettlement (settlement-quote → settlement-attest) ONLY,
//               once it is configured; the older RedeemFeeRouter can then no
//               longer be signed for, and the plain composer path
//               (/execute) always refuse a fee (FEE_ROUTER_REQUIRED).
//   fee = 0  →  the existing free path (/execute), unchanged.
//
// RedeemFeeRouter is only a path while RedeemSettlement is not configured, and
// only on Robinhood Chain: its vault and router exist nowhere else.
// -----------------------------------------------------------------------------

export type FeeRedemptionPath = 'SETTLEMENT' | 'FEE_ROUTER' | 'NONE';

export function feeRedemptionPath(chain: string): FeeRedemptionPath {
  if (redeemSettlementAddressFor(chain)) return 'SETTLEMENT';
  if (chain === 'robinhood' && DEPLOYED_CONTRACTS.redeemFeeRouter && DEPLOYED_CONTRACTS.creatorRewardsVault) return 'FEE_ROUTER';
  return 'NONE';
}
