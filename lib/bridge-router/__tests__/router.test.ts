import { beforeEach, describe, expect, it, vi } from 'vitest';
import { quote, type RouterDeps } from '../index';
import { encodeOrder, type ArrivalOrder } from '../../bag-arrival/order';
import { addPayload, findPayload } from '../carriers/across';
import { landingHooks, orderInHooks } from '../carriers/cctp';
import { BridgeRouterError, type Asset, type Carrier, type CarrierId, type NetworkId, type QuoteRequest } from '../types';

const ME = '0x00000000000000000000000000000000000000AA';
const G = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const N = (x: number) => BigInt(x);

/** A bridge that keeps `bps` of what it moves. */
function bridge(id: CarrierId, assets: Asset[], ways: string[], bps: number, over: Partial<Carrier> = {}): Carrier {
  return {
    id, bridge: id, party: id,
    refuses: (from, to, asset) => (!assets.includes(asset) ? 'other asset' : ways.includes(`${from}>${to}`) ? null : 'other way'),
    quote: async ({ from, to, amount }) => {
      const scale = (n: NetworkId) => (n === 'stellar' ? N(10) : N(1));
      const received = (((amount * N(10_000 - bps)) / N(10_000)) * scale(to)) / scale(from);
      return { received, minimum: received, seconds: 10, needsClaim: false, warnings: [], calls: [{ kind: 'evm', network: from, label: 'Send', to: ME, data: '0x', value: '0' }] };
    },
    status: async () => ({ state: 'pending' }),
    ...over,
  };
}
/** One ETH unit is worth one dollar unit everywhere, swaps lose 1%, and gas is free. */
const deps = (...carriers: Carrier[]): RouterDeps => ({
  carriers,
  gasPrice: async () => N(0),
  swap: async (network, _from, amount) => ({ out: (amount * N(99)) / N(100), costBps: 100, calls: () => [{ kind: 'evm', network, label: 'Swap', to: ME, data: '0x', value: '0' }] }),
});
const ask = (from: NetworkId, to: NetworkId, over: Partial<QuoteRequest> = {}): QuoteRequest => ({
  from: { network: from, asset: 'stable', amountRaw: '1000000' }, to: { network: to, asset: 'stable' },
  sender: from === 'stellar' ? G : ME, recipient: to === 'stellar' ? G : ME, ...over,
});

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

describe('bridge router', () => {
  it('puts the route that leaves the most first', async () => {
    const { options } = await quote(ask('arbitrum', 'base'), deps(bridge('across', ['stable'], ['arbitrum>base'], 50), bridge('cctp', ['stable'], ['arbitrum>base'], 1)));
    expect(options.map((o) => [o.id, o.costBps, o.valueRaw])).toEqual([['cctp:arbitrum>base:stable', 1, '999900'], ['across:arbitrum>base:stable', 50, '995000']]);
  });

  it('takes the network fees off before it compares', async () => {
    const d = deps(bridge('cctp', ['eth'], ['arbitrum>base'], 1, { quote: async (r) => ({ ...(await bridge('cctp', ['eth'], [], 1).quote(r)), needsClaim: true }) }), bridge('across', ['eth'], ['arbitrum>base'], 100));
    const request = ask('arbitrum', 'base', { from: { network: 'arbitrum', asset: 'eth', amountRaw: '1000000000' }, to: { network: 'base', asset: 'eth' } });
    const { options } = await quote(request, { ...d, gasPrice: async (n) => (n === 'base' ? N(200) : N(0)) });
    // Claiming costs 250,000 gas at 200 wei: 5% of this payment.
    expect(options.map((o) => [o.legs[0].carrier, o.costBps, o.gasWei])).toEqual([['across', 100, '0'], ['cctp', 501, '50000000']]);
  });

  it('leaves out a route that loses a tenth or more, and says so', async () => {
    const d = deps(bridge('layerzero', ['eth'], ['base>robinhood'], 2_000));
    const request = ask('base', 'robinhood', { from: { network: 'base', asset: 'eth', amountRaw: '1000000' }, to: { network: 'robinhood', asset: 'eth' } });
    const refused = await quote(request, d);
    expect(refused.options).toEqual([]);
    expect(refused.unavailable).toContainEqual(expect.objectContaining({ bridge: 'layerzero', reason: 'It would lose about 20% of the money.' }));
    const allowed = await quote({ ...request, allowExpensive: true }, d);
    expect(allowed.options[0].warnings[0]).toBe('This route loses about 20.0% of the money.');
  });

  it('goes through a middle network only when it has an address to rest at', async () => {
    const d = deps(bridge('cctp', ['stable'], ['stellar>base'], 0), bridge('layerzero', ['eth'], ['base>robinhood'], 300));
    expect((await quote(ask('stellar', 'robinhood'), d)).options).toEqual([]);
    const { options } = await quote(ask('stellar', 'robinhood', { from: { network: 'stellar', asset: 'stable', amountRaw: '10000000' }, middle: ME }), d);
    expect(options).toHaveLength(1);
    expect(options[0].legs.map((l) => [l.carrier, l.from, l.to, l.sent.amountRaw])).toEqual([['cctp', 'stellar', 'base', '10000000'], ['layerzero', 'base', 'robinhood', '1000000']]);
    expect(options[0].warnings).toEqual(['This route loses about 4.0% of the money.', 'The money arrives as ETH.', expect.stringContaining('Base Sepolia')]);
  });

  it('counts Stellar’s extra decimal as the same money', async () => {
    const { options } = await quote(ask('base', 'stellar'), deps(bridge('cctp', ['stable'], ['base>stellar'], 0)));
    expect(options[0]).toMatchObject({ costBps: 0, received: { amountRaw: '10000000' } });
  });

  it('prefers the asset that was asked for over a nominally better one', async () => {
    const d = deps(bridge('across', ['eth'], ['arbitrum>base'], 0), bridge('cctp', ['stable'], ['arbitrum>base'], 900));
    expect((await quote(ask('arbitrum', 'base'), d)).options.map((o) => o.received.asset)).toEqual(['stable', 'eth']);
  });

  it('keeps going when one bridge fails, without showing its raw error', async () => {
    const broken = (id: CarrierId, error: Error) => bridge(id, ['stable'], ['arbitrum>base'], 0, { quote: async () => { throw error; } });
    const { options, unavailable } = await quote(ask('arbitrum', 'base'), deps(broken('across', new Error('ECONNRESET 10.0.0.1')), broken('layerzero', new BridgeRouterError('Too small.')), bridge('cctp', ['stable'], ['arbitrum>base'], 1)));
    expect(options).toHaveLength(1);
    expect(unavailable.map((u) => u.reason)).toEqual(['It could not be asked just now.', 'Too small.']);
  });

  it('refuses requests that could lose money', async () => {
    const d = deps(bridge('cctp', ['stable'], ['base>stellar', 'arbitrum>base'], 0));
    await expect(quote(ask('base', 'base'), d)).rejects.toThrow('the same');
    await expect(quote(ask('base', 'stellar', { recipient: ME }), d)).rejects.toThrow('recipient');
    await expect(quote(ask('arbitrum', 'base', { recipient: G }), d)).rejects.toThrow('recipient');
    await expect(quote(ask('arbitrum', 'base', { recipient: '0x0000000000000000000000000000000000000000' }), d)).rejects.toThrow('recipient');
    await expect(quote(ask('arbitrum', 'base', { from: { network: 'arbitrum', asset: 'stable', amountRaw: '1.5' } }), d)).rejects.toThrow('amount');
    await expect(quote(ask('base', 'stellar', { to: { network: 'stellar', asset: 'eth' } }), d)).rejects.toThrow('no ETH');
  });

  it('offers a route that also buys the basket only for baskets, and counts what the others still cost', async () => {
    const delivered = bridge('cctp-delivered', ['stable'], ['arbitrum>base'], 300, { quote: async (r) => ({ ...(await bridge('cctp-delivered', ['stable'], [], 300).quote(r)), buysBasket: true }) });
    const d = { ...deps(delivered, bridge('cctp', ['stable'], ['arbitrum>base'], 0)), gasPrice: async (n: NetworkId) => (n === 'base' ? N(1) : N(0)) };
    const amountRaw = '18000000'; // Buying takes 900,000 gas: 5% of this.
    const request = ask('arbitrum', 'base', { from: { network: 'arbitrum', asset: 'stable', amountRaw } });
    expect((await quote(request, d)).options.map((o) => o.legs[0].carrier)).toEqual(['cctp']);
    const { options } = await quote({ ...request, basket: true, payload: '0x12' }, d);
    expect(options.map((o) => [o.legs[0].carrier, o.legs[0].buysBasket, o.signatures])).toEqual([['cctp-delivered', true, 1], ['cctp', false, 2]]);
    await expect(quote({ ...request, basket: true }, d)).rejects.toThrow('order');
  });

  it('wraps an order for BagLanding with its gas, and finds it again', () => {
    const hop = { venue: 0, nativeEth: false, tokenOut: ME as `0x${string}`, fee: 3000, tickSpacing: 0, hooks: ME as `0x${string}` };
    const order: ArrivalOrder = { owner: ME, tokenIn: ME, minAmountIn: N(1), deadline: N(1), nonce: `0x${'11'.repeat(32)}`, shares: [{ bps: N(10_000), tokenOut: ME, minOut: N(1), hops: [hop, hop] }] };
    const hooks = landingHooks(encodeOrder(order));
    expect(hooks.slice(2, 26)).toBe(Buffer.from('cctp-forward').toString('hex'));
    expect(parseInt(hooks.slice(130, 138), 16)).toBe(1_710_000);
    expect(orderInHooks(hooks)).toBe(encodeOrder(order));
    for (const other of ['0x', '0x1234', encodeOrder(order), hooks.slice(0, -2) as `0x${string}`] as const) expect(orderInHooks(other)).toBe('0x');
  });

  it('finds a payload again at the end of an Across deposit', () => {
    const deposit = '0x7b939232000000ff';
    expect(findPayload(addPayload(deposit, '0x1234'))).toBe('0x1234');
    expect(addPayload(deposit, '0x')).toBe(deposit);
    for (const data of [deposit, '0x4241475f', '0x000000094241475f'] as const) expect(findPayload(data)).toBe('0x');
  });
});
