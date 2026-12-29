import { describe, expect, it } from 'vitest';
import { JourneyError, advance, judgeBranch, nextStep, reshare, statusOf, type Branch, type Journey, type Money, type Transfer } from '../journey';

const money = (network: Money['network'], amount: number, asset: Money['asset'] = 'stable'): Money => ({ network, asset, amount: BigInt(amount) });
const start: Branch = { network: 'arbitrum', shareBps: 5000, strategy: { id: 'steady', name: 'Steady' }, goal: 'INVEST', money: money('base', 100), transfer: null, position: null, maxCostBps: 1000, log: [] };
const j: Journey = { id: '1', createdAt: 0, from: 'base', paid: money('base', 200), returnTo: 'base', owner: { evm: '0x1', stellar: 'G' }, branches: [start] };
const transfer = (from: Transfer['from'], to: Transfer['to'], amount: number): Transfer => ({ carrier: 'cctp', bridge: 'CCTP', from, to, sourceTxHash: '0x1', sent: money(from, amount), startedAt: 0, needsClaim: false });

describe('a branch on another network', () => {
  it('goes out, is invested, and comes back, with one next step at every point', () => {
    let b = start;
    const step = () => nextStep(j, b).kind;
    expect(step()).toBe('SEND');
    b = advance(b, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' });
    expect(step()).toBe('WAIT');
    b = advance(b, { kind: 'CLAIMABLE' });
    expect([step(), statusOf(j, b)]).toEqual(['CLAIM', 'NEEDS_CLAIM']);
    b = advance(b, { kind: 'ARRIVED', money: money('arbitrum', 99), hash: '0x2' });
    expect(nextStep(j, b)).toEqual({ kind: 'OPEN', network: 'arbitrum', money: money('arbitrum', 99) });
    b = advance(b, { kind: 'OPENED', position: { id: 'p', shareBps: 10000 }, hash: '0x3' });
    expect([step(), statusOf(j, b)]).toEqual(['NONE', 'INVESTED']);
    b = advance(b, { kind: 'GOAL', goal: 'RETURN' });
    expect(step()).toBe('CLOSE');
    b = advance(b, { kind: 'CLOSED', money: money('arbitrum', 98), hash: '0x4' });
    expect(nextStep(j, b)).toMatchObject({ kind: 'SEND', from: 'arbitrum', to: 'base' });
    b = advance(b, { kind: 'SENT', transfer: transfer('arbitrum', 'base', 98), hash: '0x5' });
    b = advance(b, { kind: 'ARRIVED', money: money('base', 97), hash: '0x6' });
    expect([step(), statusOf(j, b)]).toEqual(['NONE', 'IN_WALLET']);
    expect(b.log.map((l) => l.hash)).toEqual(['0x1', '0x2', '0x3', '0x4', '0x5', '0x6']);
  });

  it('can be turned around at any point, wherever the money is', () => {
    const back = (b: Branch) => nextStep(j, advance(b, { kind: 'GOAL', goal: 'RETURN' }));
    expect(back(start).kind).toBe('NONE'); // never left
    const moving = advance(start, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' });
    expect(back(moving).kind).toBe('WAIT');
    const arrived = advance(moving, { kind: 'ARRIVED', money: money('arbitrum', 99), hash: null });
    expect(back(arrived)).toMatchObject({ kind: 'SEND', to: 'base' });
  });

  it('returns to the network the user chooses', () => {
    const open = { ...start, money: money('arbitrum', 9), goal: 'RETURN' as const };
    expect(nextStep({ ...j, returnTo: 'arbitrum' }, open).kind).toBe('NONE');
    expect(nextStep({ ...j, returnTo: 'stellar' }, open)).toMatchObject({ kind: 'SEND', to: 'stellar' });
  });

  it('swaps the dollar for XLM before a Stellar strategy, and back before leaving', () => {
    const stellar = { ...start, network: 'stellar' as const, money: money('stellar', 9) };
    expect(nextStep(j, stellar)).toMatchObject({ kind: 'SWAP', to: 'xlm' });
    const xlm = advance(stellar, { kind: 'SWAPPED', money: money('stellar', 70, 'xlm'), hash: '0x1' });
    expect(nextStep(j, xlm).kind).toBe('OPEN');
    const back = { ...xlm, goal: 'RETURN' as const };
    expect(nextStep(j, back)).toMatchObject({ kind: 'SWAP', to: 'stable' });
    expect(nextStep({ ...j, returnTo: 'stellar' }, back).kind).toBe('NONE');
  });

  it('takes the money back when the sending transaction failed', () => {
    const moving = advance(start, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' });
    const b = advance(moving, { kind: 'REVERTED' });
    expect([b.money, b.log, nextStep(j, b).kind]).toEqual([money('base', 100), [], 'SEND']);
  });

  it('puts refunded money back where it was sent from and waits for the user', () => {
    const moving = advance(start, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' });
    const b = advance(moving, { kind: 'REFUNDED', hash: '0x9' });
    expect(b.money).toEqual(money('base', 100));
    expect(nextStep(j, b).kind).toBe('NONE');
  });

  it('refuses an event that does not fit where the money is', () => {
    expect(() => advance(start, { kind: 'ARRIVED', money: money('arbitrum', 1), hash: null })).toThrow(JourneyError);
    expect(() => advance(start, { kind: 'SENT', transfer: transfer('arbitrum', 'base', 1), hash: '0x' })).toThrow('another network');
    expect(() => advance(start, { kind: 'CLOSED', money: money('base', 1), hash: '0x' })).toThrow('no position');
    const moving = advance(start, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' });
    expect(() => advance(moving, { kind: 'SENT', transfer: transfer('base', 'arbitrum', 100), hash: '0x1' })).toThrow('no money');
  });
});

describe('which branches are worth it', () => {
  const cost = (costBps: number) => ({ costBps, signatures: 2, seconds: 20 });
  it('leaves out a branch the transfer would eat, unless the user insists', () => {
    expect(judgeBranch('base', 'base', null).included).toBe(true);
    expect(judgeBranch('base', 'arbitrum', cost(2)).included).toBe(true);
    expect(judgeBranch('base', 'robinhood', cost(2200))).toMatchObject({ included: false, reason: 'TOO_EXPENSIVE' });
    expect(judgeBranch('base', 'robinhood', cost(2200), true).included).toBe(true);
    expect(judgeBranch('base', 'stellar', null, true)).toMatchObject({ included: false, reason: 'NO_ROUTE' });
  });

  it('gives a left-out share to the others', () => {
    const shares = [{ network: 'base' as const, shareBps: 3000 }, { network: 'arbitrum' as const, shareBps: 3000 }, { network: 'robinhood' as const, shareBps: 4000 }];
    const plans = [judgeBranch('base', 'base', null), judgeBranch('base', 'arbitrum', cost(2)), judgeBranch('base', 'robinhood', cost(2200))];
    expect(reshare(shares, plans)).toEqual([{ network: 'base', shareBps: 5000 }, { network: 'arbitrum', shareBps: 5000 }]);
    expect(reshare(shares, [])).toEqual([]);
  });
});
