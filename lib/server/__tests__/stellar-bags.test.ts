import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ bagCount: vi.fn(), getBag: vi.fn(), buys: vi.fn() }));
vi.mock('@/lib/stellar/client', () => ({ bagClient: client }));

beforeEach(() => {
  vi.resetModules();
  client.getBag.mockImplementation(async (id: number) => ({ id, name: `Bag ${id}`, creator: 'G', assets: [], createdAt: 0 }));
  client.buys.mockResolvedValue(1);
});

describe('listStellarBags', () => {
  it('lists the newest first, without the leftovers of a browser test', async () => {
    client.bagCount.mockResolvedValue(5);
    const { listStellarBags } = await import('../stellar-bags');
    expect((await listStellarBags()).map((b) => b.id)).toEqual([4, 1, 0]);
  });

  it('asks again after a failure instead of remembering it', async () => {
    client.bagCount.mockRejectedValueOnce(new Error('down')).mockResolvedValue(1);
    const { listStellarBags } = await import('../stellar-bags');
    await expect(listStellarBags()).rejects.toThrow('down');
    expect(await listStellarBags()).toHaveLength(1);
  });
});
