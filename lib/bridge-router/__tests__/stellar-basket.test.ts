import { Keypair } from '@stellar/stellar-sdk';
import { BagError, type BagQuote } from '@bagprotocol/stellar';
import { describe, expect, it, vi } from 'vitest';
import { STELLAR, STELLAR_CASH } from '@/lib/config/stellar';
import { orderFromHex } from '@/lib/stellar/arrival';
import { planStellarBasket, retryStellarBasket, settleStellarBasket, startStellarBasket, takeBackStellar, type StellarAsk, type StellarPlanDeps, type StellarSide } from '../stellar-basket';
import type { StellarBasket, Transfer, TransferDeps } from '../transfer';
import type { Call, QuoteRequest, QuoteResult } from '../types';

const PAYER = `0x${'5'.repeat(40)}`;
const OWNER = Keypair.random().publicKey();
const ask: StellarAsk = { bagId: 'stellar-1', from: { network: 'base', asset: 'stable', amountRaw: '1000000' }, payer: PAYER, owner: OWNER };

function world({ arrives = [9_990_000], out = [100n] }: { arrives?: number[]; out?: bigint[] } = {}) {
  const next = <T,>(list: T[]) => (list.length > 1 ? list.shift()! : list[0]);
  const sent: string[] = [];
  const saves: (Transfer | null)[] = [];
  const call = (label: string): Call => ({ kind: 'evm', network: 'base', label, to: '0x', data: '0x', value: '0' });
  const quote = vi.fn(async (r: QuoteRequest): Promise<QuoteResult> => {
    const got = `${next(arrives)}`;
    const received = { asset: 'stable' as const, amountRaw: got, minimumRaw: got };
    const leg = { carrier: 'cctp' as const, bridge: 'Circle CCTP', party: 'Circle', from: 'base' as const, to: 'stellar' as const, sent: { asset: 'stable' as const, amountRaw: r.from.amountRaw }, received, seconds: 20, needsClaim: true, buysBasket: false, calls: [call('Approve'), call('Send')] };
    return { options: [{ id: 'one', legs: [leg], received, valueRaw: got, costBps: 10, gasWei: '0', seconds: 20, signatures: 3, warnings: [] }], unavailable: [] };
  });
  const plan: StellarPlanDeps = {
    quote, dollars: async (x) => x,
    bag: async (bagId, amountIn): Promise<BagQuote> => {
      const expectedOut = next(out);
      return { bagId, tokenIn: 'x', amountIn, deadline: 0, positions: [{ token: STELLAR_CASH.address, weightBps: 10_000, amountIn, leg: { venue: STELLAR.venue.address, path: [STELLAR_CASH.address], amountIn, minOut: (expectedOut * 97n) / 100n, expectedOut, priceImpactBps: 0 } as never }] };
    },
  };
  const settle = vi.fn(async (_t: Transfer, basket: { network: string }, hash: string | null) => ({ state: 'bought' as const, network: basket.network as 'stellar', hash, note: null }));
  const deps: TransferDeps = {
    quote, status: async () => ({ state: 'needsClaim', asset: 'stable', amountRaw: '1', payload: '0x', claim: { kind: 'stellar', network: 'stellar', label: 'Receive the USDC', operationXdr: '' } }),
    send: async (c) => (sent.push(c.label), { hash: `0x${c.label}`, mined: Promise.resolve() }),
    save: (t) => saves.push(t), step: () => {}, sleep: async () => {}, cancelled: () => false, settle,
  };
  return { deps, plan, quote, sent, saves, settle };
}

describe('a basket on Stellar paid from another network', () => {
  it('sends the money to an address made from the order, which travels along', async () => {
    const { plan, quote } = world();
    const found = (await planStellarBasket(ask, plan))!;
    const order = orderFromHex(found.basket.order);
    expect(order).toMatchObject({ owner: OWNER, bagId: 1, minAmountIn: 9_790_200n });
    expect(quote.mock.calls[1][0]).toMatchObject({ recipient: found.basket.vault, payload: found.basket.order });
    expect(found.basket.vault).toMatch(/^C/);
  });

  it('refuses when less arrives than the order needs', async () => {
    await expect(planStellarBasket(ask, world({ arrives: [9_990_000, 9_000_000] }).plan)).rejects.toThrow(/price moved/);
  });

  it('pays on the paying network and signs nothing on Stellar', async () => {
    const { deps, plan, sent, saves, settle } = world();
    const shown = (await planStellarBasket(ask, plan))!;
    expect(await startStellarBasket(deps, ask, shown, plan)).toMatchObject({ state: 'bought' });
    expect(sent).toEqual(['Approve', 'Send']);
    expect(saves[0]).toMatchObject({ basket: { network: 'stellar', bagId: 'stellar-1' }, at: { ref: { sourceTxHash: '0xSend' } } });
    expect(settle).toHaveBeenCalledOnce();
  });

  it('does not pay when the basket got more expensive than the minimum on screen', async () => {
    const { deps, plan, sent } = world({ out: [100n, 90n] });
    const shown = (await planStellarBasket(ask, plan))!;
    await expect(startStellarBasket(deps, ask, shown, plan)).rejects.toThrow(/prices on Stellar moved/);
    expect(sent).toEqual([]);
  });
});

describe('finishing it on Stellar', () => {
  const basket: StellarBasket = { bagId: 'stellar-1', network: 'stellar', order: '0x', vault: 'C' };
  const transfer: Transfer = { to: { network: 'stellar', asset: 'stable' }, recipient: 'C', acceptedBps: 0, basket, at: { ref: { carrier: 'cctp', from: 'base', to: 'stellar', sourceTxHash: '0x1' } } };
  const refusal = (status: number) => Object.assign(new Error('no'), { status });
  const failed = () => new Error('The purchase did not go through.', { cause: new BagError('SIMULATION_FAILED', 'x') });
  const side = (over: Partial<StellarSide>): StellarSide => ({
    deliver: async () => ({ state: 'bought', hash: 'aa' }), collect: vi.fn(async () => ({ hash: 'bb', received: [1n] })), outcome: async () => null, waits: async () => true, ...over,
  });

  it('lets BAG do it, and asks again while the payment is still on its way', async () => {
    const { deps, saves } = world();
    const deliver = vi.fn<StellarSide['deliver']>().mockResolvedValueOnce({ state: 'pending' }).mockRejectedValueOnce(refusal(502)).mockResolvedValue({ state: 'bought', hash: 'aa' });
    const on = side({ deliver });
    expect(await settleStellarBasket(deps, transfer, basket, on)).toEqual({ state: 'bought', network: 'stellar', hash: 'aa', note: null });
    expect(on.collect).not.toHaveBeenCalled();
    expect(saves).toEqual([null]);
  });

  it('asks the buyer only when BAG cannot, and not when it was bought already', async () => {
    const { deps } = world();
    const deliver = async () => { throw refusal(503); };
    expect(await settleStellarBasket(deps, transfer, basket, side({ deliver }))).toMatchObject({ state: 'bought', hash: 'bb' });
    const done = side({ deliver, outcome: async () => ({ state: 'returned', hash: 'cc' }) });
    expect(await settleStellarBasket(deps, transfer, basket, done)).toEqual({ state: 'returned', network: 'stellar', hash: 'cc' });
    expect(done.collect).not.toHaveBeenCalled();
  });

  it('keeps a purchase the prices refused, to try again or take the money', async () => {
    const { deps, saves } = world();
    const stuck = side({ deliver: async () => ({ state: 'held' }) });
    expect(await settleStellarBasket(deps, transfer, basket, stuck)).toEqual({ state: 'held' });
    expect(saves).toMatchObject([{ held: true }]);
    await expect(retryStellarBasket(deps, transfer, stuck)).rejects.toThrow(/still worse/);
    const own = side({ deliver: async () => { throw refusal(503); }, collect: async () => { throw failed(); } });
    expect(await settleStellarBasket(deps, transfer, basket, own)).toEqual({ state: 'held' });
    // The money is not there: nothing to hold.
    await expect(settleStellarBasket(deps, transfer, basket, { ...own, waits: async () => false })).rejects.toThrow(/did not go through/);
    expect(await takeBackStellar(deps, transfer, stuck)).toEqual({ state: 'returned', network: 'stellar', hash: 'bb' });
    expect(saves.at(-1)).toBeNull();
  });
});
