import { zeroAddress, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { COMPOSER_VENUES } from '../../bag-composer/config';
import { append, possible, resolve, type Draft } from '../draft';
import { advance, checkFlow, startFlow } from '../flow';
import { recordSent, type PreparedStage } from '../index';
import { FlowWaiting, PriceMoved, agreedFor, runFlow, type FlowDeps, type SavedFlow } from '../run';
import type { Step } from '../types';

const n = BigInt;
const owner = '0x00000000000000000000000000000000000000a1' as Hex;
const usdc = COMPOSER_VENUES.base.stable;
const away = COMPOSER_VENUES.arbitrum.stable;
const from = { network: 'base' as const, token: usdc as string, amount: n(100) };
const call = (label: string) => ({ to: owner, data: '0x' as Hex, value: n(0), label });

const ran = (network: 'base' | 'arbitrum', until: number, expected: number, left: number | null): PreparedStage => ({
  kind: 'RUN', network, until, simulated: null,
  plan: { calls: [call('Allow'), call('Run')], gains: [{ step: 0, token: network === 'base' ? usdc : away, place: owner, expected: n(expected), minimum: n(0) }], left: left === null ? null : { token: usdc, expected: n(left), minimum: n(0) }, impactBps: 0 },
});
const send = {
  kind: 'SEND',
  route: { costBps: 1, received: { asset: 'stable', amountRaw: '49' }, legs: [{ carrier: 'cctp', bridge: 'Circle CCTP', from: 'base', to: 'arbitrum', calls: [{ kind: 'evm', network: 'base', label: 'Pay', to: owner, data: '0x', value: '0' }] }] },
} as unknown as PreparedStage;

const { steps } = resolve(from, [{ kind: 'VAULT', share: 50 }, { kind: 'BRIDGE', to: 'arbitrum', asset: 'stable' }, { kind: 'VAULT', share: 100 }]);
const stages = [ran('base', 1, 50, 50), send, ran('arbitrum', 3, 49, null)];
const begin = (over: Step[] = steps): SavedFlow => ({ flow: startFlow('1', 0, from, over), owner, sent: null, agreed: agreedFor(from, stages) });

function deps(over: Partial<FlowDeps> = {}) {
  const saves: SavedFlow[] = [];
  const sent: string[] = [];
  const d: FlowDeps = {
    prepare: async (s) => stages[{ 0: 0, 1: 1, 2: 2 }[s.flow.next]!],
    ran: (s, r) => advance(s.flow, { kind: 'RAN', until: s.sent!.until, left: s.sent!.until === 1 ? { ...from, amount: n(50) } : null, hash: r.transactionHash }),
    paid: (s, stage, hash) => recordSent(s.flow, stage, hash, 1),
    follow: async (flow) => ({ flow: advance(flow, { kind: 'ARRIVED', money: { network: 'arbitrum', token: away, amount: n(49) }, hash: '0xarrived' }), status: null }),
    send: async (c) => { sent.push(c.label); return { hash: `0x${sent.length}`, mined: Promise.resolve() }; },
    receipt: async (_, hash) => ({ status: 'success', logs: [], transactionHash: hash }),
    save: (s) => void saves.push(s),
    step: () => undefined, sleep: async () => undefined, cancelled: () => false,
    ...over,
  };
  return { d, saves, sent };
}

describe('runFlow', () => {
  it('signs, sends, waits and carries on to the end', async () => {
    const { d, sent } = deps();
    const end = await runFlow(d, begin());
    expect(sent).toEqual(['Allow', 'Run', 'Pay', 'Allow', 'Run']);
    expect(end.flow).toMatchObject({ next: 3, money: null, transfer: null });
  });

  it('saves the hash before the confirmation, and after a closed page waits for it instead of paying again', async () => {
    const first = deps({ receipt: async () => { throw new Error('node is away'); } });
    await expect(runFlow(first.d, begin([steps[0]]))).rejects.toThrow('node is away');
    const kept = first.saves.at(-1)!;
    expect(kept.sent).toEqual({ hash: '0x2', network: 'base', until: 1 });
    const second = deps();
    await runFlow(second.d, kept);
    expect(second.sent).toEqual([]);
  });

  it('keeps the money and the step when the transaction fails on chain', async () => {
    const { d, saves } = deps({ receipt: async (_, hash) => ({ status: 'reverted', logs: [], transactionHash: hash }) });
    await expect(runFlow(d, begin())).rejects.toThrow(/still in your wallet/);
    expect(saves.at(-1)).toMatchObject({ sent: null, flow: { next: 0, money: from } });
  });

  it('signs nothing at a worse price until the user goes on', async () => {
    const { d, saves, sent } = deps({ prepare: async (s) => (s.flow.next === 0 ? ran('base', 1, 40, 50) : stages[s.flow.next]) });
    await expect(runFlow(d, begin())).rejects.toBeInstanceOf(PriceMoved);
    expect(sent).toEqual([]);
    await runFlow(d, saves.at(-1)!);
    expect(sent[0]).toBe('Allow');
  });

  it('asks for the last step on arrival once, and takes it as done when someone else delivered it', async () => {
    const claim = { kind: 'evm' as const, network: 'arbitrum' as const, label: 'Receive', to: owner, data: '0x' as Hex, value: '0' };
    const needs = async (flow: Parameters<FlowDeps['follow']>[0]) => ({ flow, status: { state: 'needsClaim' as const, claim, amountRaw: '49', asset: 'stable' as const, payload: '0x' as Hex } });
    const own = deps({ follow: needs });
    await runFlow(own.d, begin());
    expect(own.sent.filter((l) => l === 'Receive')).toHaveLength(1);

    const arrived = deps().d.follow;
    const follow = vi.fn(arrived).mockImplementationOnce(needs);
    const other = deps({ follow });
    const plain = other.d.send;
    other.d.send = async (c) => { if (c.label === 'Receive') throw new Error('nonce already used'); return plain(c); };
    expect((await runFlow(other.d, begin())).flow.next).toBe(3);
  });

  it('stops asking when the screen is gone', async () => {
    const { d, sent } = deps({ cancelled: () => true });
    await expect(runFlow(d, begin())).rejects.toBeInstanceOf(FlowWaiting);
    expect(sent).toEqual([]);
  });
});

describe('the steps on screen', () => {
  it('uses each network’s own addresses, also after the money moved', () => {
    const drafts: Draft[] = [{ kind: 'BRIDGE', to: 'robinhood', asset: 'stable' }, { kind: 'VAULT', share: 50 }, { kind: 'BUY', symbols: ['tAAPL', 'tNVDA', 'tTSLA'], share: 100 }];
    const { steps: out, spots } = resolve(from, drafts);
    expect(checkFlow(from, out)).toBeNull();
    expect(spots.map((s) => s.network)).toEqual(['base', 'robinhood', 'robinhood', 'robinhood']);
    expect(out[2]).toMatchObject({ tokens: [{ weightBps: 3334 }, { weightBps: 3333 }, { weightBps: 3333 }] });
  });

  it('offers only what works there, and leaves half for a step added after one that takes all', () => {
    expect(possible({ network: 'robinhood', token: usdc })).not.toContain('LEND');
    expect(possible({ network: 'base', token: zeroAddress })).toEqual(['SWAP', 'BUY', 'LEND', 'BRIDGE']);
    expect(possible({ network: 'stellar', token: 'stable' })).toEqual(['BRIDGE']);
    const drafts = append(from, [{ kind: 'VAULT', share: 100 }], 'BUY');
    expect(drafts[0]).toEqual({ kind: 'VAULT', share: 50 });
    expect(checkFlow(from, resolve(from, drafts).steps)).toBeNull();
  });
});
