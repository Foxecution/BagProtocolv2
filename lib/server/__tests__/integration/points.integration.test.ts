import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { createBag } from '@/lib/server/bag-repo';
import { getUserPoints } from '@/lib/server/points';
import { TestDatabase, createTestDatabase, validRecipeInput } from './pg-harness';
import { ASSET, insertPurchaseIntent, insertRedeemIntent, newWallet } from './economics-harness';

// Points from real accounting rows: a purchase through apply_purchase_execution, a settled sale's recorded result.

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ mode: 'fresh' });
});
afterAll(async () => {
  await db?.drop();
});

describe('getUserPoints (real PostgreSQL)', () => {
  it('scores the investor for holding and the creator for the capped on-chain fee', async () => {
    const creator = await newWallet(db);
    const investor = await newWallet(db);
    const r = await createBag(db.client, { slug: `points-${Date.now()}`, creatorId: creator.userId, mutability: 'MUTABLE', recipe: validRecipeInput({ performanceFeeBps: 2000 }), reason: 't' });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const bagId = r.bag.id;
    const p = await insertPurchaseIntent(db, { ...investor, bagId, sharesRaw: '100' });
    await db.service.query('select apply_purchase_execution($1, $2, $3::jsonb, $4, 18, $5, $6)', [p, bagId, JSON.stringify([{ ...ASSET, delta_raw: '100', cost_quote: '10' }]), '100', investor.userId, '10']);

    const sale = await insertRedeemIntent(db, { ...investor, bagId, sharesRaw: '1', redeemValueQuote: '15' });
    const plan = { schema: 1, result: { txHash: `0x${'1'.repeat(64)}`, blockNumber: '1', logIndex: '0', received: '15000000', feeBase: '5000000', fee: '1000000', userProceeds: '14000000', creator: getAddress(creator.wallet), executor: '0x02' } };
    await db.admin.query('update redeem_intents set settlement_plan = $2::jsonb where id = $1', [sale, JSON.stringify(plan)]);

    const user = (w: { userId: string; wallet: string }) => ({ userId: w.userId, walletAddress: w.wallet });
    const in5Days = Date.now() + 5 * 86_400_000 + 60_000;
    const in30Days = Date.now() + 30 * 86_400_000 + 60_000;
    expect(await getUserPoints(db.client, user(investor), in5Days)).toEqual({ total: 50, holding: 50, creator: 0 });
    // $1 of fee is worth 100 points, but only 50 while the investor's holding has earned 50.
    expect(await getUserPoints(db.client, user(creator), in5Days)).toEqual({ total: 50, holding: 0, creator: 50 });
    expect(await getUserPoints(db.client, user(creator), in30Days)).toEqual({ total: 100, holding: 0, creator: 100 });
  });
});
