// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Signer } from '@bagprotocol/stellar';
import type { RouteOption } from '@/lib/bridge-router/types';

const mocks = vi.hoisted(() => ({ quote: vi.fn(), status: vi.fn(), sendCalls: vi.fn(), swapOnStellar: vi.fn(), openOnStellar: vi.fn(), closeOnStellar: vi.fn(), swapCost: vi.fn(), planOpen: vi.fn(), receipt: vi.fn() }));
vi.mock('@/lib/bridge-router', () => ({ quote: mocks.quote, status: mocks.status }));
vi.mock('../stellar-branch', () => ({ swapOnStellar: mocks.swapOnStellar, openOnStellar: mocks.openOnStellar, closeOnStellar: mocks.closeOnStellar, swapCost: mocks.swapCost }));
vi.mock('../plan', () => ({ planOpen: mocks.planOpen }));
vi.mock('../reads', () => ({ aaveStatus: async () => ({ open: true, room: BigInt(1), apyPercent: 1 }) }));
vi.mock('../client', async (original) => ({
  ...(await original<typeof import('../client')>()),
  sendCalls: mocks.sendCalls,
  strategyDeps: () => ({ client: { getBalance: async () => BigInt(10) ** BigInt(18), getTransactionReceipt: mocks.receipt } }),
}));

import { TransactionRevertedError } from '../client';
import { TransferCostError, loadJourneys, lookAt, previewJourney, runJourney, startJourney, type BranchPreview, type RunnerContext, type Share } from '../journey-runner';

const EVM = '0x1111111111111111111111111111111111111111';
const G = 'GBYPNLQT54PEJ5HQ5WNXYM4A3AKWMOHZW3MC2EAM4TGIV2XGRIGHO3RS';
const owner = { evm: EVM, stellar: G };
const ctx: RunnerContext = { evm: EVM, stellar: { address: G } as Signer, say: () => {}, changed: () => {} };
const never = () => false;

const route = (to: 'arbitrum' | 'stellar' | 'robinhood', costBps = 5): RouteOption => ({
  id: 'x', costBps, gasWei: '0', seconds: 20, signatures: 3, warnings: [], valueRaw: '99', received: { asset: 'stable', amountRaw: '99', minimumRaw: '99' },
  legs: [{ carrier: 'cctp', bridge: 'CCTP', party: 'Circle', from: 'base', to, seconds: 20, needsClaim: true, buysBasket: false, calls: [], sent: { asset: 'stable', amountRaw: '100' }, received: { asset: 'stable', amountRaw: '99', minimumRaw: '99' } }],
});
const share = (network: Share['network'], shareBps: number): Share => ({ network, shareBps, strategy: { id: network === 'stellar' ? '0' : 'octopus', name: 'S' } });
const included = (s: Share): BranchPreview => ({ share: s, plan: { network: s.network, included: true, transfer: null }, pays: BigInt(s.shareBps), bridge: null, arrives: null, highestCostBps: 0, signatures: 1, warnings: [], reason: null });
const begin = (...shares: Share[]) => startJourney({ owner, from: 'base', asset: 'stable', amount: BigInt(10_000), previews: shares.map(included) });
const branch = (i = 0) => loadJourneys()[0].branches[i];

beforeEach(() => {
  window.localStorage.clear();
  vi.resetAllMocks();
  mocks.receipt.mockRejectedValue(new Error('not found'));
  mocks.quote.mockResolvedValue({ options: [route('arbitrum')], unavailable: [] });
});

describe('sending a branch to another network', () => {
  it('stores the hash before the transaction is confirmed, so a closed page can follow it', async () => {
    let stored: string | undefined;
    mocks.sendCalls.mockImplementation(async (_c, _o, _calls, p) => {
      p.onLastSent('0xabc');
      stored = branch().transfer?.sourceTxHash;
      throw new Error('the page lost its connection');
    });
    const j = begin(share('arbitrum', 10_000));
    let looks = 0;
    mocks.status.mockResolvedValue({ state: 'pending' });
    const errors = await runJourney(j.id, ctx, () => ++looks > 3);
    expect([stored, errors, branch().money]).toEqual(['0xabc', {}, null]);

    mocks.status.mockResolvedValue({ state: 'arrived', asset: 'stable', amountRaw: '9900', destinationTxHash: '0xd' });
    await lookAt(j.id, () => {});
    expect(branch()).toMatchObject({ transfer: null, money: { network: 'arbitrum', amount: BigInt(9900) } });
    expect(mocks.sendCalls).toHaveBeenCalledTimes(1);
  });

  it('puts the money back when the transaction failed on chain', async () => {
    mocks.sendCalls.mockImplementation(async (_c, _o, _calls, p) => { p.onLastSent('0xabc'); throw new TransactionRevertedError(); });
    const j = begin(share('arbitrum', 10_000));
    const errors = await runJourney(j.id, ctx, never);
    expect(errors.arbitrum).toBeInstanceOf(TransactionRevertedError);
    expect(branch()).toMatchObject({ transfer: null, money: { network: 'base', amount: BigInt(10_000) } });
  });

  it('asks again when the transfer became more expensive than agreed, and signs nothing', async () => {
    mocks.quote.mockResolvedValue({ options: [route('arbitrum', 2700)], unavailable: [] });
    const j = begin(share('arbitrum', 10_000));
    const errors = await runJourney(j.id, ctx, never);
    expect(errors.arbitrum).toBeInstanceOf(TransferCostError);
    expect(mocks.sendCalls).not.toHaveBeenCalled();
  });

  it('refuses another wallet than the one that started', async () => {
    const j = begin(share('arbitrum', 10_000));
    const errors = await runJourney(j.id, { ...ctx, evm: '0x2222222222222222222222222222222222222222' }, never);
    expect(errors.arbitrum?.message).toMatch(/Connect the wallet that started/);
    expect(mocks.quote).not.toHaveBeenCalled();
  });

  it('goes on with the other branches when one stops', async () => {
    mocks.quote.mockResolvedValue({ options: [], unavailable: [{ bridge: 'b', from: 'base', to: 'arbitrum', reason: 'Closed today.' }] });
    const j = begin(share('arbitrum', 5_000), share('stellar', 5_000));
    const saved = loadJourneys()[0];
    saved.branches[1].money = { network: 'stellar', asset: 'stable', amount: BigInt(50) };
    const { saveJourney } = await import('../journey-runner');
    saveJourney(saved);
    mocks.swapOnStellar.mockResolvedValue({ hash: 's', received: BigInt(130) });
    mocks.openOnStellar.mockResolvedValue({ hash: 'o', units: [BigInt(7)] });
    const errors = await runJourney(j.id, ctx, never);
    expect(Object.keys(errors)).toEqual(['arbitrum']);
    expect(errors.arbitrum?.message).toContain('Closed today.');
    expect(mocks.openOnStellar).toHaveBeenCalledWith(0, BigInt(130), 1000, ctx.stellar);
    expect(branch(1)).toMatchObject({ money: null, position: { id: '0', units: [BigInt(7)] } });
  });
});

describe('the preview', () => {
  const ask = (insist: Share['network'][] = [], stellar: string | null = G) =>
    previewJourney({ owner: { evm: EVM, stellar }, from: 'base', asset: 'stable', amount: BigInt(1_000), shares: [share('base', 5_000), share('robinhood', 2_500), share('stellar', 2_500)], insist });

  beforeEach(() => {
    mocks.quote.mockImplementation(async (r) => ({ options: [route(r.to.network, r.to.network === 'robinhood' ? 2700 : 100)], unavailable: [] }));
    mocks.planOpen.mockResolvedValue({ calls: [1, 2], impactBps: 10 });
    mocks.swapCost.mockResolvedValue(200);
  });

  it('leaves out a branch whose transfer eats its value and hands its share to the others', async () => {
    const [base, robinhood, stellar] = await ask();
    expect(robinhood).toMatchObject({ plan: { included: false }, pays: BigInt(0) });
    expect(robinhood.reason).toContain('27%');
    expect(base.pays + stellar.pays).toBeGreaterThanOrEqual(BigInt(999));
    expect([base.signatures, stellar.signatures, stellar.highestCostBps]).toEqual([2, 5, 298]);
  });

  it('includes it when the user insists, and then accepts that cost while sending', async () => {
    const previews = await ask(['robinhood']);
    expect(previews[1].pays).toBe(BigInt(250));
    startJourney({ owner, from: 'base', asset: 'stable', amount: BigInt(1_000), previews });
    expect(loadJourneys()[0].branches.map((b) => b.maxCostBps)).toEqual([1000, 2900, 1000]);
  });

  it('counts the swap on Stellar, and says when no Stellar wallet is connected', async () => {
    mocks.swapCost.mockResolvedValue(1_500);
    expect((await ask())[2].plan.included).toBe(false);
    expect((await ask([], null))[2].reason).toMatch(/Connect a Stellar wallet/);
  });
});

describe('taking part of a shared Stellar position', () => {
  it('takes what this branch added, whatever else came in or went out', async () => {
    const { sharesOf } = await vi.importActual<typeof import('../stellar-branch')>('../stellar-branch');
    const n = (...xs: number[]) => xs.map(BigInt);
    expect(sharesOf(n(100, 50), n(100, 50))).toEqual([10_000, 10_000]);
    expect(sharesOf(n(100, 50), n(400, 100))).toEqual([2_500, 5_000]); // opened again after this branch
    expect(sharesOf(n(100, 50), n(30, 0))).toEqual([10_000, 0]); // partly taken out elsewhere
  });

  it('finishes the branch when someone already took it all back', async () => {
    mocks.closeOnStellar.mockResolvedValue(null);
    const j = begin(share('stellar', 10_000));
    const saved = loadJourneys()[0];
    Object.assign(saved.branches[0], { money: null, position: { id: '0', units: [BigInt(5)] }, goal: 'RETURN' });
    (await import('../journey-runner')).saveJourney(saved);
    expect(await runJourney(j.id, ctx, never)).toEqual({});
    expect(mocks.closeOnStellar).toHaveBeenCalledWith(0, [BigInt(5)], ctx.stellar);
    expect(branch()).toMatchObject({ position: null, money: { amount: BigInt(0) } });
  });
});
