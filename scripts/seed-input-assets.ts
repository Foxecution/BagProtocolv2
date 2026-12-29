// -----------------------------------------------------------------------------
// scripts/seed-input-assets.ts — registers a small, verified set of
// deposit-input assets in the Asset Registry (`assets` table), via the
// existing `registerAsset()` (lib/server/asset-repo.ts). Additive only —
// does not touch scripts/seed-bags.ts or anything it seeds.
//
// Why this exists: the Purchase Preview flow (Phase 12) restricts the
// "you pay" asset to the verified Asset Registry (never a hardcoded native
// equity ticker list — see PurchasePreviewModal's module doc). Nothing
// seeds that registry today, so without this script the registry is empty
// and the preview has nothing to offer as an input asset.
//
// The rows come from lib/config/chains.ts: each test network's own stablecoin
// (Circle's test USDC, Paxos's test USDG) and its wrapped ETH, plus BAG's own test stocks (lib/config/test-tokens.ts). Native ETH needs
// no row (lib/server/payment-assets.ts).
//
// Run with: npx tsx scripts/seed-input-assets.ts
// Requires the same env vars as any other server-side Supabase call
// (SUPABASE_URL_TESTNET, SUPABASE_SERVICE_ROLE_KEY_TESTNET — see .env.example).
// -----------------------------------------------------------------------------

import './load-env';
import { supabaseAdmin } from '@/lib/supabase/server';
import { registerAsset } from '@/lib/server/asset-repo';
import { BAG_CHAINS } from '@/lib/config/chains';
import { TEST_STOCKS } from '@/lib/config/test-tokens';
import type { RegisterAssetInput } from '@/lib/server/asset-repo';

const INPUT_ASSETS: RegisterAssetInput[] = [...TEST_STOCKS.map((t) => ({ ...t, assetType: 'crypto' as const })), ...Object.values(BAG_CHAINS).flatMap(({ chain, sweepOutputToken: s, wrappedNativeAddress }) => [
  { chain, address: s.address, symbol: s.symbol, decimals: s.decimals, name: s.symbol, assetType: 'crypto' as const },
  ...(wrappedNativeAddress ? [{ chain, address: wrappedNativeAddress, symbol: 'WETH', decimals: 18, name: 'Wrapped Ether', assetType: 'crypto' as const }] : []),
])];

async function main() {
  const admin = supabaseAdmin();
  let registered = 0;
  let alreadyPresent = 0;
  let failed = 0;

  for (const asset of INPUT_ASSETS) {
    const result = await registerAsset(admin, asset);
    if (result.ok) {
      registered += 1;
      console.log(`REGISTERED  ${asset.symbol} (${asset.chain}:${asset.address})`);
    } else if (result.error === 'DUPLICATE_ASSET') {
      alreadyPresent += 1;
      console.log(`ALREADY SET ${asset.symbol} (${asset.chain}:${asset.address})`);
    } else {
      failed += 1;
      console.error(`FAILED      ${asset.symbol}: ${result.message}`);
    }
  }

  console.log(`\n${registered} registered, ${alreadyPresent} already present, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
