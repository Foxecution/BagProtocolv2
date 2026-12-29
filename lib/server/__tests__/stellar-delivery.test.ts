import { Keypair } from '@stellar/stellar-sdk';
import { BagError, keypairSigner } from '@bagprotocol/stellar';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
import { STELLAR_USDC } from '@/lib/bridge-router/assets';
import { deliverOnStellar, deliveryKey, type DeliveryDeps } from '../stellar-delivery';

const key = Keypair.random();
const failed = () => new BagError('SIMULATION_FAILED', 'x');
function deps(over: Partial<Omit<DeliveryDeps, 'client'>> & { client?: Partial<DeliveryDeps['client']>; deadline?: number; tokenIn?: string } = {}) {
  const { client, deadline = Date.now() / 1000 + 600, tokenIn = STELLAR_USDC, ...rest } = over;
  const calls = { callOpen: vi.fn(async () => ({ hash: 'mint', value: null })), executeOrder: vi.fn(async () => ({ hash: 'buy', value: [1n] })), refundOrder: vi.fn(async () => ({ hash: 'back', value: 1n })), ...client };
  const order = { owner: 'G', bagId: 1, tokenIn, minAmountIn: 1n, routes: [], deadline, nonce: new Uint8Array(32) };
  return {
    signer: keypairSigner(key), find: vi.fn(async () => ({ order, message: '0x01', attestation: '0x02' })), outcome: vi.fn(async () => null), waiting: vi.fn(async () => 0n),
    fund: vi.fn(async () => {}), sleep: async () => {}, mayPay: async () => true, ...rest, client: calls as unknown as DeliveryDeps['client'],
  } satisfies DeliveryDeps;
}
const run = (d: DeliveryDeps) => deliverOnStellar('base', '0x1', d);

describe('BAG finishing a purchase on Stellar', () => {
  it('brings the money in and buys', async () => {
    const d = deps();
    expect(await run(d)).toEqual({ state: 'bought', hash: 'buy' });
    expect(d.client.callOpen).toHaveBeenCalledOnce();
    const there = deps({ waiting: vi.fn(async () => 5n) });
    await run(there);
    expect(there.client.callOpen).not.toHaveBeenCalled();
  });

  it('waits for Circle, and sends nothing for one that is already over', async () => {
    expect(await run(deps({ find: vi.fn(async () => null) }))).toEqual({ state: 'pending' });
    const over = deps({ outcome: vi.fn(async () => ({ state: 'returned' as const, hash: 'old' })) });
    expect(await run(over)).toEqual({ state: 'returned', hash: 'old' });
    expect(over.client.callOpen).not.toHaveBeenCalled();
  });

  it('holds the money when the prices refuse, and returns it after the deadline', async () => {
    expect(await run(deps({ client: { executeOrder: vi.fn(async () => { throw failed(); }) } }))).toEqual({ state: 'held' });
    const late = deps({ deadline: 1 });
    expect(await run(late)).toEqual({ state: 'returned', hash: 'back' });
    expect(late.client.executeOrder).not.toHaveBeenCalled();
  });

  it('opens its account when it is missing, and tries again when two purchases collide', async () => {
    const callOpen = vi.fn().mockRejectedValueOnce(new Error('Account not found: G')).mockRejectedValueOnce(new BagError('SUBMIT_FAILED', 'x')).mockResolvedValue({ hash: 'mint' });
    const d = deps({ client: { callOpen } });
    expect(await run(d)).toMatchObject({ state: 'bought' });
    expect(d.fund).toHaveBeenCalledExactlyOnceWith(key.publicKey());
  });

  it('pays for nothing once the budget is used up, and looking stays free', async () => {
    const mayPay = vi.fn(async () => false);
    const d = deps({ mayPay });
    await expect(run(d)).rejects.toThrow(/budget/);
    expect(d.client.callOpen).not.toHaveBeenCalled();
    mayPay.mockClear();
    expect(await run(deps({ mayPay, find: vi.fn(async () => null) }))).toEqual({ state: 'pending' });
    expect(mayPay).not.toHaveBeenCalled();
  });

  it('refuses other tokens, and never spends without an answer about the last try', async () => {
    await expect(run(deps({ tokenIn: 'C' }))).rejects.toThrow(/not a BAG order/);
    const unsure = vi.fn(async () => { throw new BagError('UNCONFIRMED', 'x'); });
    await expect(run(deps({ client: { executeOrder: unsure } }))).rejects.toThrow();
    expect(unsure).toHaveBeenCalledOnce();
  });

  it('makes the same account from the same secret, and none without one', () => {
    const env = (SESSION_SECRET?: string, STELLAR_DELIVERY_SECRET?: string) => ({ SESSION_SECRET, STELLAR_DELIVERY_SECRET }) as unknown as NodeJS.ProcessEnv;
    expect(deliveryKey(env('a'.repeat(32)))!.publicKey()).toBe(deliveryKey(env('a'.repeat(32)))!.publicKey());
    expect(deliveryKey(env('b'.repeat(32)))!.publicKey()).not.toBe(deliveryKey(env('a'.repeat(32)))!.publicKey());
    expect(deliveryKey(env('short'))).toBeNull();
    // A secret of its own wins, so a new sign-in secret does not change the account.
    const own = deliveryKey(env('a'.repeat(32), 'c'.repeat(32)))!.publicKey();
    expect(own).not.toBe(deliveryKey(env('a'.repeat(32)))!.publicKey());
    expect(deliveryKey(env('b'.repeat(32), 'c'.repeat(32)))!.publicKey()).toBe(own);
    expect(deliveryKey(env('a'.repeat(32), 'short'))).toBeNull();
  });
});
