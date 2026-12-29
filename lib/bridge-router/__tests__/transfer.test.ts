import { describe, expect, it, vi } from 'vitest';
import { RevertedError, StillOnTheWay, followTransfer, startTransfer, type Transfer, type TransferDeps } from '../transfer';
import type { Call, Leg, QuoteRequest, RouteOption, TransferStatus } from '../types';

const ME = `0x${'5'.repeat(40)}` as const;
const call = (network: 'base' | 'arbitrum' | 'robinhood', label: string): Call => ({ kind: 'evm', network, label, to: ME, data: '0x', value: '0' });
const leg = (from: 'base' | 'arbitrum' | 'robinhood', to: Leg['to'], asset: 'stable' | 'eth' = 'stable'): Leg => ({
  carrier: 'cctp', bridge: 'Circle CCTP', party: 'Circle', from, to, seconds: 20, needsClaim: true, buysBasket: false,
  sent: { asset, amountRaw: '100' }, received: { asset, amountRaw: '99', minimumRaw: '98' }, calls: [call(from, 'Approve'), call(from, 'Send')],
});
const option = (legs: Leg[], costBps = 10, id = legs.map((l) => `${l.from}>${l.to}`).join('+')): RouteOption => ({
  id, legs, costBps, received: legs[legs.length - 1].received, valueRaw: '99', gasWei: '0', seconds: 20, signatures: 3, warnings: [],
});
const request: QuoteRequest = { from: { network: 'base', asset: 'stable', amountRaw: '100' }, to: { network: 'arbitrum', asset: 'stable' }, sender: ME, recipient: ME, middle: ME };
const claimable: TransferStatus = { state: 'needsClaim', claim: call('arbitrum', 'Receive'), amountRaw: '99', asset: 'stable', payload: '0x' };
const arrived: TransferStatus = { state: 'arrived', amountRaw: '99', asset: 'stable', destinationTxHash: '0xd', payload: '0x' };

function world(over: Partial<TransferDeps> = {}) {
  let n = 0;
  const sent: string[] = [];
  const saves: (Transfer | null)[] = [];
  const deps: TransferDeps = {
    quote: vi.fn(async () => ({ options: [option([leg('base', 'arbitrum')])], unavailable: [] })),
    status: vi.fn(async () => claimable),
    send: vi.fn(async (c: Call) => (sent.push(c.label), { hash: `0x${++n}`, mined: Promise.resolve() })),
    save: (t) => void saves.push(t),
    step: () => {},
    sleep: async () => {},
    cancelled: () => false,
    settle: async () => { throw new Error('no basket here'); },
    ...over,
  };
  return { deps, sent, saves };
}
const shown = option([leg('base', 'arbitrum')]);

describe('startTransfer', () => {
  it('signs in order, saves the payment, claims it and forgets it once it is there', async () => {
    const { deps, sent, saves } = world();
    expect(await startTransfer(deps, request, shown)).toMatchObject({ state: 'arrived', amountRaw: '99' });
    expect(sent).toEqual(['Approve', 'Send', 'Receive']);
    expect(saves[0]).toMatchObject({ at: { ref: { carrier: 'cctp', sourceTxHash: '0x2' } } });
    expect(saves[1]).toBeNull();
  });

  it('sends nothing when the route is gone or got more expensive than what was shown', async () => {
    const gone = world({ quote: async () => ({ options: [], unavailable: [] }) });
    await expect(startTransfer(gone.deps, request, shown)).rejects.toThrow('Nothing was sent');
    const dear = world({ quote: async () => ({ options: [option([leg('base', 'arbitrum')], 100)], unavailable: [] }) });
    await expect(startTransfer(dear.deps, request, shown)).rejects.toThrow('now costs 1.00%');
    expect([...gone.sent, ...dear.sent]).toEqual([]);
  });

  it('forgets a payment that surely failed, keeps one that could only not be watched', async () => {
    const failing = (error: Error) =>
      world({ send: async (c) => { const mined = c.label === 'Send' ? Promise.reject(error) : Promise.resolve(); mined.catch(() => {}); return { hash: '0x9', mined }; } });
    const reverted = failing(new RevertedError('failed'));
    await expect(startTransfer(reverted.deps, request, shown)).rejects.toThrow('failed');
    expect(reverted.saves.at(-1)).toBeNull();

    const blind = failing(new Error('timeout'));
    expect(await startTransfer(blind.deps, request, shown)).toMatchObject({ state: 'arrived' });
  });

  it('stays saved when the screen is closed on the way', async () => {
    let closed = false;
    const { deps, saves } = world({ status: async () => { closed = true; return { state: 'pending' }; }, cancelled: () => closed });
    await expect(startTransfer(deps, request, shown)).rejects.toBeInstanceOf(StillOnTheWay);
    expect(saves).toHaveLength(1);
    expect(saves[0]).not.toBeNull();
  });
});

describe('followTransfer', () => {
  const onTheWay: Transfer = { to: request.to, recipient: ME, middle: ME, acceptedBps: 60, at: { ref: { carrier: 'cctp', from: 'base', to: 'arbitrum', sourceTxHash: '0x1' } } };

  it('takes a delivery someone else made as arrived', async () => {
    const answers = [claimable, arrived];
    const { deps } = world({ status: async () => answers.shift()!, send: async () => { throw new Error('nonce already used'); } });
    expect(await followTransfer(deps, onTheWay)).toMatchObject({ state: 'arrived', hash: '0xd' });
  });

  it('goes on from a middle network, and stops there when the way on costs more than was agreed', async () => {
    const viaBase: Transfer = { ...onTheWay, at: { ref: { carrier: 'layerzero', from: 'robinhood', to: 'base', sourceTxHash: '0x1' } } };
    const ok = world({ status: async () => arrived });
    expect(await followTransfer(ok.deps, viaBase)).toMatchObject({ state: 'arrived' });
    expect(ok.saves[0]).toMatchObject({ at: { rest: { network: 'base', asset: 'stable', amountRaw: '99' } } });

    const dear = world({ status: async () => arrived, quote: async () => ({ options: [option([leg('base', 'arbitrum')], 900)], unavailable: [] }) });
    await expect(followTransfer(dear.deps, viaBase)).rejects.toThrow('at your own address on Base Sepolia');
    expect(dear.sent).toEqual([]);
    expect(dear.saves.at(-1)).toMatchObject({ at: { rest: { network: 'base' } } });
  });

  it('says when the money went back', async () => {
    const { deps, saves } = world({ status: async () => ({ state: 'refunded', refundTxHash: '0xr' }) });
    expect(await followTransfer(deps, onTheWay)).toEqual({ state: 'refunded', hash: '0xr' });
    expect(saves).toEqual([null]);
  });
});
