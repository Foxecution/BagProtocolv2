import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBag } from '@/lib/server/bag-repo';
import { TestDatabase, createTestDatabase, validRecipeInput } from './pg-harness';
import { ASSET, insertPurchaseIntent, insertRedeemIntent, newWallet } from './economics-harness';

// The Portfolio page's EVM source over the production SQL: a bag still held and a bag sold completely, whose result
// must not disappear with its holdings. Only the chain and the price are stand-ins.

vi.mock('@/lib/blockchain/rpc/clients', () => ({
  getChainPublicClient: () => ({
    getChainId: async () => 46630,
    getBlockNumber: async () => BigInt(1),
    multicall: async ({ contracts }: { contracts: unknown[] }) => contracts.map(() => ({ status: 'success', result: BigInt(10) ** BigInt(18) })),
  }),
}));
vi.mock('@/lib/server/price-provider', () => ({ getPriceProvider: () => ({}), getDisplayPriceProvider: () => ({ getPrice: async () => ({ price: '150' }) }) }));

const { loadEvmPortfolio } = await import('@/lib/server/portfolio/evm-source');
const ONE = '1000000000000000000';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ mode: 'fresh' });
});
afterAll(async () => {
  await db?.drop();
});

describe('portfolio overview over a real database', () => {
  it('values the open bag and keeps the result of the sold one, for this user only', async () => {
    const creator = await newWallet(db);
    const u = await newWallet(db);
    const other = await newWallet(db);
    const bag = async (slug: string) => {
      const r = await createBag(db.client, { slug, creatorId: creator.userId, mutability: 'MUTABLE', recipe: { ...validRecipeInput({ performanceFeeBps: 0 }), name: slug } as never, reason: 't' });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.bag.id;
    };
    const buy = async (who: typeof u, bagId: string) => {
      const intentId = await insertPurchaseIntent(db, { ...who, bagId, sharesRaw: ONE });
      await db.service.query('select apply_purchase_execution($1, $2, $3::jsonb, $4, 18, $5, $6)', [intentId, bagId, JSON.stringify([{ ...ASSET, delta_raw: ONE, cost_quote: '100' }]), ONE, who.userId, '100']);
    };
    const kept = await bag('kept-bag');
    const sold = await bag('sold-bag');
    await buy(u, kept);
    await buy(u, sold);
    await buy(other, kept);
    const intentId = await insertRedeemIntent(db, { ...u, bagId: sold, sharesRaw: ONE, redeemValueQuote: '130' });
    await db.service.query('select apply_redeem_execution($1, $2, $3::jsonb, $4, 18, $5, $6, 0, $7)', [
      intentId, sold, JSON.stringify([{ chain: ASSET.chain, address: ASSET.address, quantity_raw: ONE, proceeds_quote: '130' }]), ONE, u.userId, '130', creator.userId,
    ]);

    const r = await loadEvmPortfolio(db.client, { userId: u.userId, walletAddress: u.wallet });
    expect(r.networks).toContainEqual(expect.objectContaining({ id: 'robinhood', status: 'OK' }));
    const byId = new Map(r.positions.map((p) => [p.id, p]));
    expect(byId.size).toBe(2);
    expect(byId.get(kept)).toMatchObject({ closed: false, exposure: '150', value: '150', costBasis: '100', realizedPnl: '0' });
    expect(byId.get(sold)).toMatchObject({ closed: true, value: null, realizedPnl: '30' });
  });
});
