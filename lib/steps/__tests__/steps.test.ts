import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, erc20Abi, zeroAddress, type Hex, type PublicClient } from 'viem';
import { COMPOSER_VENUES } from '../../bag-composer/config';
import { YIELD_VAULTS } from '../../config/yield-vaults';
import type { QuoteResult, TransferStatus } from '../../bridge-router';
import { BAG_STEPS_ABI } from '../abi';
import { advance, checkFlow, loadFlow, nextAction, saveFlow, startFlow, type FlowRecord } from '../flow';
import { follow, prepareNext, quoteFlow, recordRun, recordSent, type World } from '../index';
import { explainRevert, simulateCalls } from '../simulate';
import type { Money, Step, Transfer } from '../types';

const n = BigInt;
const me = '0x00000000000000000000000000000000000000a1' as Hex;
const usdc = { arbitrum: COMPOSER_VENUES.arbitrum.stable, base: COMPOSER_VENUES.base.stable };
const vault = YIELD_VAULTS.find((v) => v.chain === 'base')!.address;
const money = (over: Partial<Money> = {}): Money => ({ network: 'arbitrum', token: usdc.arbitrum, amount: n(100_000_000), ...over });
const bridge = (over = {}): Step => ({ kind: 'BRIDGE', to: 'base', asset: 'stable', ...over });
const buy: Step = { kind: 'BUY', tokens: [{ address: '0x00000000000000000000000000000000000000b1', symbol: 'X', weightBps: 10_000 }] };
const transfer = (sent: Money): Transfer => ({ carrier: 'cctp', bridge: 'Circle CCTP', from: 'arbitrum', to: 'base', sourceTxHash: '0x1', sent, startedAt: 1 });
const start = (steps: Step[], from = money()) => startFlow('1', 0, from, steps);

describe('checkFlow', () => {
  const refuses = (from: Money, steps: Step[], index: number, words: RegExp) => {
    expect(() => checkFlow(from, steps)).toThrow(words);
    try { checkFlow(from, steps); } catch (e) { expect((e as { index?: number }).index).toBe(index); }
  };

  it('follows the money through swaps, shares and bridges', () => {
    expect(checkFlow(money(), [{ kind: 'LEND', shareBps: 5000 }, bridge(), { kind: 'VAULT', vault, shareBps: 2500 }, buy])).toBeNull();
    expect(checkFlow(money(), [bridge({ asset: 'eth' })])).toEqual({ network: 'base', token: zeroAddress });
    expect(checkFlow(money(), [bridge({ to: 'stellar' })])).toEqual({ network: 'stellar', token: 'stable' });
  });

  it('names the step that cannot work', () => {
    refuses(money(), [buy, bridge()], 1, /nothing is left/);
    refuses(money(), [{ kind: 'SWAP', token: buy.kind === 'BUY' ? buy.tokens[0].address : me, symbol: 'X' }, bridge()], 1, /Swap first/);
    refuses(money(), [bridge({ to: 'arbitrum' })], 0, /already on that network/);
    refuses(money(), [bridge({ to: 'stellar', asset: 'eth' })], 0, /no ETH on Stellar/);
    refuses(money(), [bridge({ to: 'stellar' }), buy], 1, /On Stellar/);
    refuses(money({ token: zeroAddress }), [{ kind: 'LEND' }], 0, /Aave does not take/);
    refuses(money(), [{ kind: 'VAULT', vault: me }], 0, /not one of the listed vaults/);
    refuses(money(), [{ kind: 'BUY', tokens: [{ address: vault, symbol: 'X', weightBps: 9_000 }] }], 0, /100%/);
    refuses(money(), [{ kind: 'LEND', shareBps: 0 }], 0, /share/);
    refuses(money({ token: COMPOSER_VENUES.arbitrum.weth }), [bridge()], 0, /WETH/);
  });
});

describe('the record of a chain', () => {
  const steps: Step[] = [{ kind: 'LEND', shareBps: 5000 }, bridge(), buy];
  const half = money({ amount: n(50) });

  it('cuts the chain at the bridge and always knows where the money is', () => {
    let f = start(steps);
    expect(nextAction(f)).toMatchObject({ kind: 'RUN', network: 'arbitrum', until: 1, steps: [steps[0]] });
    f = advance(f, { kind: 'RAN', until: 1, left: half, hash: '0xa' });
    expect(nextAction(f)).toMatchObject({ kind: 'SEND', from: 'stable', to: 'base', asset: 'stable', money: half });
    f = advance(f, { kind: 'SENT', transfer: transfer(half) });
    expect(f.money).toBeNull();
    f = loadFlow(saveFlow(f)); // a reload in the middle
    expect(nextAction(f)).toMatchObject({ kind: 'WAIT', transfer: { sourceTxHash: '0x1', sent: { amount: n(50) } } });
    f = advance(f, { kind: 'ARRIVED', money: { network: 'base', token: usdc.base, amount: n(49) }, hash: '0xb' });
    expect(nextAction(f)).toMatchObject({ kind: 'RUN', network: 'base', until: 3, money: { amount: n(49) }, steps: [buy] });
    f = advance(f, { kind: 'RAN', until: 3, left: null, hash: '0xc' });
    expect(nextAction(f)).toEqual({ kind: 'DONE' });
    expect(f.log).toHaveLength(4);
  });

  it('turns the other asset into the one the next steps were made for', () => {
    let f = advance(start([bridge(), buy]), { kind: 'SENT', transfer: transfer(money()) });
    f = advance(f, { kind: 'ARRIVED', money: { network: 'base', token: zeroAddress, amount: n(5) }, hash: null });
    expect(nextAction(f)).toMatchObject({ steps: [{ kind: 'SWAP', token: usdc.base }, buy], until: 2 });
  });

  it('gives a refund back to the wallet and waits for the user', () => {
    let f = advance(start([bridge(), buy]), { kind: 'SENT', transfer: transfer(money()) });
    f = advance(f, { kind: 'REFUNDED', hash: '0xd' });
    expect(f.money).toEqual(money());
    expect(nextAction(f)).toEqual({ kind: 'DONE' });
    expect(nextAction(advance(f, { kind: 'CONTINUE' }))).toMatchObject({ kind: 'SEND' });
  });

  it('refuses an event that does not fit where the money is', () => {
    const f = start(steps);
    expect(() => advance(f, { kind: 'ARRIVED', money: half, hash: null })).toThrow();
    expect(() => advance(f, { kind: 'SENT', transfer: transfer(half) })).toThrow(); // lending comes first
    expect(() => advance(f, { kind: 'RAN', until: 0, left: half, hash: '0x' })).toThrow();
    expect(() => advance(f, { kind: 'RAN', until: 1, left: { ...half, network: 'base' }, hash: '0x' })).toThrow();
  });
});

const route = (over = {}) => ({
  id: 'cctp', costBps: 1, valueRaw: '0', gasWei: '0', seconds: 20, signatures: 3, warnings: [],
  received: { asset: 'stable' as const, amountRaw: '99000000', minimumRaw: '99000000' },
  legs: [{ carrier: 'cctp' as const, bridge: 'Circle CCTP', party: 'Circle', from: 'arbitrum' as const, to: 'base' as const, seconds: 20, needsClaim: true, buysBasket: false, calls: [], sent: { asset: 'stable' as const, amountRaw: '100000000' }, received: { asset: 'stable' as const, amountRaw: '99000000', minimumRaw: '99000000' } }],
  ...over,
});
const requests: { method: string; params: [{ blockStateCalls: { calls: { from: Hex; to: Hex }[] }[] }] }[] = [];
/** A node where every call succeeds, and a vault that gives one share per unit. */
const client = {
  request: async (r: never) => {
    requests.push(r);
    const { calls } = (r as (typeof requests)[number]).params[0].blockStateCalls[0];
    return [{ calls: calls.map(() => ({ status: '0x1', gasUsed: '0x10', returnData: '0x', logs: [] })) }];
  },
  readContract: async ({ functionName, args }: { functionName: string; args: [bigint] }) => (functionName === 'previewDeposit' ? args[0] : n(0)),
} as unknown as PublicClient;
const world = (over: Partial<World> = {}): World => ({
  deps: (chain) => ({ client, composer: me, steps: '0x00000000000000000000000000000000000000cc', now: () => 0, referenceImpactBps: async () => null, search: { chain, venues: COMPOSER_VENUES[chain], quote: async (q) => q.map(() => n(0)) } }),
  bridges: async () => ({ options: [route()], unavailable: [] }) as QuoteResult,
  status: async () => ({ state: 'pending' }) as TransferStatus,
  ...over,
});
const across: Step[] = [{ kind: 'LEND', shareBps: 5000 }, bridge(), { kind: 'VAULT', vault }];

describe('quoteFlow and prepareNext', () => {
  it('prices and tries every stage before the first signature, on what the one before delivers', async () => {
    requests.length = 0;
    const asked: string[] = [];
    const q = await quoteFlow(money(), across, { evm: me }, {}, world({ bridges: async (r) => { asked.push(r.from.amountRaw); return { options: [route()], unavailable: [] } as QuoteResult; } }));
    expect(q.stages.map((s) => s.kind)).toEqual(['RUN', 'SEND', 'RUN']);
    expect(asked).toEqual(['50000000']);
    expect(q.stages[2]).toMatchObject({ network: 'base', plan: { gains: [{ expected: n(99_000_000) }] } });
    expect(q.end).toBeNull();
    expect(q.signatures).toBe(2 + 3 + 2);
    // The second network has no money yet: the pool manager lends it to the simulation first.
    const later = requests[1].params[0].blockStateCalls[0].calls;
    expect(later[0]).toMatchObject({ from: COMPOSER_VENUES.base.poolManager, to: usdc.base });
    expect(later).toHaveLength(3);
  });

  it('never picks a route with a stop, and says why no bridge can take it', async () => {
    const stop = route({ legs: [route().legs[0], route().legs[0]] });
    await expect(prepareNext(start([bridge()]), { evm: me }, {}, world({ bridges: async () => ({ options: [stop], unavailable: [{ bridge: 'Across', from: 'arbitrum', to: 'base', reason: 'Too much.' }] }) as QuoteResult }))).rejects.toThrow('Across: Too much.');
  });

  it('asks for a Stellar address only when the chain goes there', async () => {
    await expect(prepareNext(start([bridge({ to: 'stellar' })]), { evm: me }, {}, world())).rejects.toThrow(/Stellar wallet/);
  });

  it('follows a transfer to its end from the saved record', async () => {
    const f = start([bridge()]);
    const stage = await prepareNext(f, { evm: me }, {}, world());
    if (stage?.kind !== 'SEND') throw new Error('expected a transfer');
    const sent: FlowRecord = loadFlow(saveFlow(recordSent(f, stage, '0xfeed', 5)));
    expect((await follow(sent, world())).flow).toBe(sent);
    const arrived = await follow(sent, world({ status: async () => ({ state: 'arrived', amountRaw: '7', asset: 'stable', destinationTxHash: '0xe', payload: '0x' }) }));
    expect(arrived.flow.money).toEqual({ network: 'base', token: usdc.base, amount: n(7) });
    const failed = await follow(sent, world({ status: async () => ({ state: 'failed', reason: 'x' }) }));
    expect(failed.flow).toMatchObject({ money: money(), paused: true });
  });

  it('reads what is left from the receipt, and only from its own contract', async () => {
    const f = start([{ kind: 'LEND', shareBps: 5000 }, bridge()]);
    const steps = world().deps('arbitrum').steps;
    const stage = await prepareNext(f, { evm: me }, {}, world());
    const log = (address: Hex, amount: number) => ({ address, topics: encodeEventTopics({ abi: BAG_STEPS_ABI, eventName: 'Returned', args: { user: me, token: usdc.arbitrum } }), data: encodeAbiParameters([{ type: 'uint256' }], [n(amount)]) });
    const receipt = { status: 'success', transactionHash: '0xaa', logs: [log(vault, 999), log(steps, 42)] };
    expect(recordRun(f, stage as never, steps, me, receipt as never).money).toEqual({ network: 'arbitrum', token: usdc.arbitrum, amount: n(42) });
    expect(() => recordRun(f, stage as never, steps, me, { ...receipt, status: 'reverted' } as never)).toThrow(/failed on chain/);
  });
});

describe('simulateCalls', () => {
  const call = { to: vault, data: '0x' as Hex, value: n(0), label: '' };
  const node = (results: object[]) => ({ request: async () => [{ calls: results }] }) as unknown as PublicClient;

  it('adds up what the owner gains and spends', async () => {
    const log = (from: Hex, to: Hex, value: number) => ({ address: usdc.base, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }), data: encodeAbiParameters([{ type: 'uint256' }], [n(value)]) });
    const out = await simulateCalls(node([{ status: '0x1', gasUsed: '0x5', returnData: '0x', logs: [log(me, vault, 10), log(vault, me, 3), log(vault, vault, 9)] }]), me, [call]);
    expect(out).toEqual({ gains: { [usdc.base.toLowerCase()]: n(-7) }, gas: n(5) });
  });

  it('says in words why a call would fail', async () => {
    const data = encodeErrorResult({ abi: BAG_STEPS_ABI, errorName: 'InsufficientOutput', args: [me, n(1), n(2)] });
    await expect(simulateCalls(node([{ status: '0x0', gasUsed: '0x5', returnData: '0x', logs: [], error: { data } }]), me, [call])).rejects.toThrow(/price moved/);
    expect(explainRevert(encodeErrorResult({ abi: BAG_STEPS_ABI, errorName: 'Error', args: ['51'] }))).toMatch(/Aave takes no more/);
    expect(explainRevert(encodeErrorResult({ abi: BAG_STEPS_ABI, errorName: 'SupplyCapExceeded' }))).toMatch(/Aave takes no more/);
    expect(explainRevert('0x', 'insufficient funds for gas')).toMatch(/not enough money/);
  });
});
