import { describe, expect, it, vi } from 'vitest';
import { encodeOrder, type ArrivalOrder } from '../../bag-arrival/order';
import { DEPLOYMENTS } from '../../config/deployments';
import { oneGoIsBetter, planBasket, settleBasket, startBasket, type BasketDeps, type SettleDeps } from '../basket';
import type { BasketOrder, Transfer, TransferDeps } from '../transfer';
import type { Call, QuoteRequest, QuoteResult } from '../types';

const ME = `0x${'5'.repeat(40)}` as const;
const VAULT = `0x${'7'.repeat(40)}` as const;
DEPLOYMENTS.arbitrum = { landing: VAULT };
const FEE = BigInt(400_000);
const order = (minAmountIn: bigint): ArrivalOrder => ({ owner: ME, tokenIn: ME, minAmountIn, shares: [], deadline: BigInt(4_000_000_000), nonce: `0x${'1'.repeat(64)}` });
const ask = { bagId: 'bag', network: 'arbitrum' as const, from: { network: 'base' as const, amountRaw: '10000000' }, owner: ME };

function world(costs = [400]) {
  const sent: string[] = [];
  const saves: (Transfer | null)[] = [];
  const call = (label: string): Call => ({ kind: 'evm', network: 'base', label, to: ME, data: '0x', value: '0' });
  const plan = vi.fn(async (_: string, amountRaw: string) => ({ order: encodeOrder(order((BigInt(amountRaw) * BigInt(97)) / BigInt(100))), vault: VAULT }));
  const quote = vi.fn(async (r: QuoteRequest): Promise<QuoteResult> => {
    const costBps = costs.length > 1 ? costs.shift()! : costs[0];
    const got = `${BigInt(r.from.amountRaw) - FEE}`;
    const received = { asset: 'stable' as const, amountRaw: got, minimumRaw: got };
    const leg = { carrier: 'cctp-delivered' as const, bridge: 'Circle', party: 'Circle', from: 'base' as const, to: 'arbitrum' as const, sent: { asset: 'stable' as const, amountRaw: r.from.amountRaw }, received, seconds: 20, needsClaim: false, buysBasket: true, expiresAt: 1, calls: [call('Approve'), call('Send')] };
    return { options: [{ id: 'one', legs: [leg], received, valueRaw: got, costBps, gasWei: '0', seconds: 20, signatures: 2, warnings: [] }], unavailable: [] };
  });
  const deps: TransferDeps = {
    quote, status: async () => ({ state: 'arrived', asset: 'stable', amountRaw: '1', destinationTxHash: '0xd', payload: '0x' }),
    send: async (c) => (sent.push(c.label), { hash: `0x${c.label}`, mined: Promise.resolve() }),
    save: (t) => saves.push(t), step: () => {}, sleep: async () => {}, cancelled: () => false,
    settle: async (_t, basket, hash) => ({ state: 'bought', network: basket.network, hash: hash!, note: null }),
  };
  return { deps, basketDeps: { quote, plan } as BasketDeps, plan, sent, saves };
}

describe('buying from another network in one go', () => {
  it('plans the order for what is left after the delivery fee', async () => {
    const { basketDeps, plan } = world();
    const found = await planBasket(ask, basketDeps);
    expect(plan.mock.calls.map((c) => c[1])).toEqual(['10000000', '9600000']);
    expect(found?.request).toMatchObject({ recipient: VAULT, basket: true });
    expect(await planBasket({ ...ask, network: 'robinhood' }, basketDeps)).toBeNull();
  });

  it('refuses an order for another wallet, or for more than what arrives', async () => {
    const { basketDeps } = world();
    await expect(planBasket({ ...ask, owner: VAULT }, basketDeps)).rejects.toThrow(/another wallet/);
    const greedy = { ...basketDeps, plan: async () => ({ order: encodeOrder(order(BigInt(9_700_000))), vault: VAULT }) };
    await expect(planBasket(ask, greedy)).rejects.toThrow(/price moved/);
  });

  it('pays, remembers the order with the payment, and settles', async () => {
    const { deps, basketDeps, sent, saves } = world();
    const shown = (await planBasket(ask, basketDeps))!.route;
    expect(await startBasket(deps, ask, shown, basketDeps)).toMatchObject({ state: 'bought', hash: '0xd' });
    expect(sent).toEqual(['Approve', 'Send']);
    expect(saves[0]).toMatchObject({ at: { ref: { sourceTxHash: '0xSend' } }, basket: { bagId: 'bag', vault: VAULT } });
  });

  it('does not pay when the cost rises while the approval is signed', async () => {
    const { deps, basketDeps, sent, saves } = world([400, 400, 400, 470]);
    const shown = (await planBasket(ask, basketDeps))!.route;
    await expect(startBasket(deps, ask, shown, basketDeps)).rejects.toThrow(/now costs 4.70%/);
    expect(sent).toEqual(['Approve']);
    expect(saves).toEqual([]);
  });
});

describe('after the money arrived', () => {
  const basket: BasketOrder = { bagId: 'bag', network: 'arbitrum', order: '0x', vault: VAULT };
  const transfer: Transfer = { to: { network: 'arbitrum', asset: 'stable' }, recipient: VAULT, at: { ref: { carrier: 'cctp-delivered', from: 'base', to: 'arbitrum', sourceTxHash: '0x1' } }, acceptedBps: 450, basket };
  const refuse = (status: number) => Object.assign(new Error('Because.'), { status });
  const settle = async (on: Partial<SettleDeps>) => {
    const { deps, saves } = world();
    const end = await settleBasket(deps, transfer, basket, '0xd', { purchaseOf: async () => ({ hash: '0xd' }), book: async () => {}, ...on }).catch((e: Error) => e.message);
    return { end, saves };
  };

  it('is done once BAG has added the purchase', async () => {
    const book = vi.fn().mockRejectedValueOnce(refuse(503)).mockResolvedValue(undefined);
    expect(await settle({ book })).toEqual({ end: { state: 'bought', network: 'arbitrum', hash: '0xd', note: null }, saves: [null] });
    expect(book).toHaveBeenCalledTimes(2);
  });

  it('keeps it until it is added, and says why when it cannot be', async () => {
    expect(await settle({ book: async () => { throw refuse(503); } })).toMatchObject({ end: expect.stringMatching(/in your wallet.*Continue/), saves: [] });
    expect(await settle({ book: async () => { throw refuse(401); } })).toMatchObject({ end: expect.stringMatching(/Sign in/), saves: [] });
    expect(await settle({ book: async () => { throw refuse(422); } })).toMatchObject({ end: { state: 'bought', note: expect.stringMatching(/Because/) }, saves: [null] });
  });

  it('leaves the choice to the owner when the basket was not bought', async () => {
    const book = vi.fn();
    expect(await settle({ purchaseOf: async () => 'held', book })).toMatchObject({ end: { state: 'held' }, saves: [{ held: true, basket }] });
    expect(book).not.toHaveBeenCalled();
    expect(await settle({ purchaseOf: async () => null })).toMatchObject({ end: expect.stringMatching(/does not show/), saves: [] });
  });
});

it('shows one network first unless it costs clearly more', () => {
  const paidRaw = BigInt(100_000_000);
  expect(oneGoIsBetter({ costBps: 40, paidRaw }, { costBps: 2, movedRaw: paidRaw }, true)).toBe(true);
  expect(oneGoIsBetter({ costBps: 400, paidRaw }, { costBps: 2, movedRaw: paidRaw }, true)).toBe(false);
  expect(oneGoIsBetter({ costBps: 400, paidRaw }, { costBps: 2, movedRaw: paidRaw }, false)).toBe(true);
  expect(oneGoIsBetter({ costBps: 400, paidRaw }, null, true)).toBe(true);
});
