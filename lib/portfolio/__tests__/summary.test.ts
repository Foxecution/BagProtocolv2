import { describe, expect, it } from 'vitest';
import { buildOverview, returnBps, unrealizedPnl } from '../summary';
import type { PortfolioNetwork, PortfolioPart, PortfolioPosition } from '../types';

const net = (id: string, over: Partial<PortfolioNetwork> = {}): PortfolioNetwork => ({ id, name: id, testnet: false, status: 'OK', ...over });
const pos = (id: string, network: string, over: Partial<PortfolioPosition> = {}): PortfolioPosition => ({
  id, name: id, symbol: null, href: null, networks: [network], testnet: false, closed: false, assets: [],
  exposure: '110', value: '110', costBasis: '100', realizedPnl: '0', interest: '0', ...over,
});
const part = (over: Partial<PortfolioPart>): PortfolioPart => ({ networks: [], positions: [], yields: [], ...over });
const build = (...parts: PortfolioPart[]) => buildOverview(parts, '2026-12-29T00:00:00Z');

describe('portfolio summary', () => {
  it('adds value, open and sold P&L and interest across networks, and keeps each network apart', () => {
    const o = build(
      part({
        networks: [net('robinhood'), net('base')],
        positions: [pos('a', 'robinhood'), pos('b', 'base', { exposure: '40', value: '40', costBasis: '50', realizedPnl: '5' })],
      }),
      part({ networks: [net('base')], yields: [{ id: 'v', network: 'base', testnet: false, name: 'v', assetSymbol: 'USDC', value: '20.5', earned: '0.5' }] })
    );
    expect(o.totals).toMatchObject({
      value: { amount: '170.5', complete: true },
      costBasis: { amount: '150', complete: true },
      unrealizedPnl: { amount: '0', complete: true },
      realizedPnl: { amount: '5', complete: true },
      yieldEarned: { amount: '0.5', complete: true },
      totalPnl: { amount: '5.5', complete: true },
      returnBps: 0,
    });
    expect(o.networks.map((n) => [n.id, n.openPositions, n.totals.value.amount, n.totals.returnBps])).toEqual([
      ['robinhood', 1, '110', 1000],
      ['base', 1, '60.5', -2000],
    ]);
  });

  it('Aave interest adds to the result, not to the value; unknown interest is flagged', () => {
    const o = build(part({ networks: [net('base')], positions: [pos('a', 'base', { interest: '2' }), pos('b', 'base', { interest: null })] }));
    expect(o.totals).toMatchObject({ value: { amount: '220', complete: true }, yieldEarned: { amount: '2', complete: false }, totalPnl: { amount: '22', complete: false } });
  });

  it('testnet money never enters a total', () => {
    const o = build(part({ networks: [net('base'), net('stellar-testnet', { testnet: true })], positions: [pos('a', 'base'), pos('s', 'stellar-testnet', { testnet: true, value: '1000000' })] }));
    expect(o.totals.value.amount).toBe('110');
    expect(o.networks.at(-1)).toMatchObject({ id: 'stellar-testnet', totals: { value: { amount: '1000000' } } });
  });

  it('an unreachable testnet does not mark real totals incomplete, an unreachable real network does', () => {
    const down = (testnet: boolean) => build(part({ networks: [net('base'), net('x', { testnet, status: 'ERROR' })], positions: [pos('a', 'base')] })).totals.value;
    expect(down(true)).toEqual({ amount: '110', complete: true });
    expect(down(false)).toEqual({ amount: '110', complete: false });
  });

  it('an unknown number is left out and flagged, not read as zero P&L', () => {
    const o = build(part({ networks: [net('base')], positions: [pos('a', 'base'), pos('b', 'base', { exposure: null, value: null, costBasis: '900' })] }));
    expect(o.totals.value).toEqual({ amount: '110', complete: false });
    expect(o.totals.unrealizedPnl).toEqual({ amount: '10', complete: false });
    expect(o.totals.returnBps).toBe(1000); // over the bag where both sides are known, not diluted by the other's cost
  });

  it('a fully sold bag counts its result only, and is listed last', () => {
    const o = build(part({ networks: [net('base')], positions: [pos('z', 'base', { closed: true, exposure: null, value: null, costBasis: null, realizedPnl: '-7' }), pos('a', 'base')] }));
    expect(o.totals).toMatchObject({ value: { amount: '110', complete: true }, realizedPnl: { amount: '-7', complete: true }, totalPnl: { amount: '3', complete: true } });
    expect(o.networks[0].openPositions).toBe(1);
    expect(o.positions.map((p) => p.id)).toEqual(['a', 'z']);
  });

  it('a bag on two networks is split by asset; its sold result stays with neither', () => {
    const asset = (network: string, v: string) => ({ network, address: '0x1', symbol: 'A', quantity: '1', price: v, exposure: v, value: v, costBasis: '1', state: 'IN_SYNC' as const });
    const o = build(part({ networks: [net('base'), net('robinhood')], positions: [pos('m', 'base', { networks: ['base', 'robinhood'], assets: [asset('base', '30'), asset('robinhood', '80')], costBasis: '2', realizedPnl: '4' })] }));
    expect(o.networks.map((n) => [n.id, n.totals.value.amount, n.totals.realizedPnl])).toEqual([
      ['robinhood', '80', { amount: '0', complete: false }],
      ['base', '30', { amount: '0', complete: false }],
    ]);
    expect(o.totals.realizedPnl).toEqual({ amount: '4', complete: true });
  });

  it('return is unknown without a cost', () => {
    expect(returnBps({ exposure: '5', costBasis: '0' })).toBeNull();
    expect(returnBps({ exposure: '5', costBasis: null })).toBeNull();
    expect(unrealizedPnl({ exposure: '1.1', costBasis: '1.2' })).toBe('-0.1');
  });
});
