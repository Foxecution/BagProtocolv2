import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { createBag } from '@/lib/server/bag-repo';
import { getCreatorPayouts } from '@/lib/server/creator-payouts';
import { loadUserActivity } from '@/lib/server/user-activity';
import { recordRedeemSettlementResult } from '@/lib/server/redeem-intent-repo';
import type { RedeemSettlementPlan } from '@/types/redeem-intent';
import { TestDatabase, createTestDatabase, validRecipeInput } from './pg-harness';
import { insertRedeemIntent, newWallet } from './economics-harness';

// A sale settled through RedeemSettlement writes no activity and no reward row for the creator (0054), so what the
// creator and a fork's root creator were paid must be readable from the verified on-chain result. Real PostgreSQL.

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ mode: 'fresh' });
});
afterAll(async () => {
  await db?.drop();
});

const CONTEXT = `0x${'ab'.repeat(32)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
let n = 0;

async function settledSale(creator: { userId: string; wallet: string }, over: { fee: string; royalty?: string; rootCreator?: string | null }, status = 'COMPLETED') {
  const r = await createBag(db.client, { slug: `payout-${Date.now()}-${n}`, creatorId: creator.userId, mutability: 'MUTABLE', recipe: validRecipeInput({ performanceFeeBps: 2000 }), reason: 't' });
  if (!r.ok) throw new Error(JSON.stringify(r));
  const investor = await newWallet(db);
  const id = await insertRedeemIntent(db, { ...investor, bagId: r.bag.id, sharesRaw: '1', redeemValueQuote: '15' });
  const plan = { schema: 1, contextHash: CONTEXT, feeRateBps: 2000, attestedAt: new Date().toISOString() } as unknown as RedeemSettlementPlan;
  await db.admin.query('update redeem_intents set settlement_plan = $2::jsonb, status = $3 where id = $1', [id, JSON.stringify(plan), status]);
  await recordRedeemSettlementResult(db.client, id, {
    ...plan,
    result: { txHash: hash(++n), blockNumber: '7', logIndex: '3', received: '15000000', feeBase: '5000000', userProceeds: '14000000', creator: getAddress(creator.wallet), executor: '0x02', ...over },
  });
  return { id, bagId: r.bag.id, bagName: r.bag.name, investor, txHash: hash(n) };
}

describe('creator payouts from settled sales (real PostgreSQL)', () => {
  it('shows a creator the fee that reached their wallet, in rewards and in activity', async () => {
    const creator = await newWallet(db);
    const s = await settledSale(creator, { fee: '1000000', royalty: '0', rootCreator: null });
    const payouts = await getCreatorPayouts(db.client, creator.wallet);
    expect(payouts).toMatchObject([{ id: `${s.id}:fee`, type: 'PERFORMANCE_FEE', amountQuote: '1', bagId: s.bagId, txHash: s.txHash }]);
    expect(payouts[0].txUrl).toMatch(new RegExp(`/tx/${s.txHash}$`));
    expect(await loadUserActivity(db.client, creator.userId, creator.wallet)).toMatchObject([{ kind: 'PERFORMANCE_FEE', action: `Earned $1.00 performance fee from ${s.bagName}` }]);
    expect(await getCreatorPayouts(db.client, s.investor.wallet)).toEqual([]);
  });

  it("splits a fork's fee: 80% to its creator, 20% to the root creator, adding up to the whole fee", async () => {
    const forker = await newWallet(db);
    const root = await newWallet(db);
    await settledSale(forker, { fee: '1000001', royalty: '200000', rootCreator: getAddress(root.wallet) });
    expect(await getCreatorPayouts(db.client, forker.wallet)).toMatchObject([{ type: 'PERFORMANCE_FEE', amountQuote: '0.800001' }]);
    expect(await getCreatorPayouts(db.client, root.wallet)).toMatchObject([{ type: 'FORK_ROYALTY', amountQuote: '0.2' }]);
  });

  it('lists nothing for a sale without a fee or one that is not completed', async () => {
    const creator = await newWallet(db);
    await settledSale(creator, { fee: '0' });
    await settledSale(creator, { fee: '1000000' }, 'FAILED');
    expect(await getCreatorPayouts(db.client, creator.wallet)).toEqual([]);
  });
});
