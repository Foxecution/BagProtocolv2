import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { erc20Abi, getAddress, parseEther, zeroAddress, type Hex } from 'viem';
import { BAG_STEPS_ABI } from '../../lib/steps/abi';
import type { LocalStep } from '../../lib/steps/flow';
import { planSteps } from '../../lib/steps/plan';
import type { Money } from '../../lib/steps/types';
import { E18, FAR, setup as base } from './helpers/composer-fixture';

// The planner and the contract together, on Uniswap's own v3 and v4 bytecode.

async function setup() {
  const c = await base();
  const aave = await c.viem.deployContract('AavePoolMock', []);
  const vault = await c.viem.deployContract('YieldVaultMock', [c.usd.address]);
  const steps = await c.viem.deployContract('BagSteps', [c.composer.address, aave.address, [vault.address]]);
  const deps = { ...c.deps, steps: getAddress(steps.address) };
  const wallet = { account: c.user.account };
  const plan = (money: Omit<Money, 'network'>, list: LocalStep[], more = {}) => planSteps(deps, { owner: c.me, money: { network: 'robinhood', ...money }, steps: list, ...more });
  const send = async (p: Awaited<ReturnType<typeof plan>>) => {
    for (const { to, data, value } of p.calls) {
      const hash = await c.user.sendTransaction({ to, data, value } as never);
      assert.equal((await c.pub.waitForTransactionReceipt({ hash })).status, 'success');
    }
  };
  const holdsNothing = async () => {
    for (const t of [c.usd, c.aapl, c.nvda, c.amkr, c.weth, vault]) assert.equal(await c.balance(t, steps.address), 0n);
    assert.equal(await c.pub.getBalance({ address: steps.address }), 0n);
    await c.holdsNothing();
  };
  const run = (args: unknown[], value = 0n, as = wallet) => steps.write.run(args as never, { ...as, value } as never);
  const swapTo = (tokenOut: Hex, hops: unknown[], minOut = 1n) => ({ weight: 1n, tokenOut, minOut, hops });
  const raw = (over: object = {}) => ({ kind: 1, bps: 10_000n, vault: zeroAddress, minShares: 0n, trades: [], ...over });
  return { ...c, aave, vault, steps, deps, plan, send, holdsNothing, run, raw, swapTo, wallet };
}

/** As quoted, or a little more: an earlier swap the other way improves a price, and the quote does not count on it. */
const near = (got: bigint, want: bigint, what: string) => assert.ok(got >= want - want / 10n ** 6n - 10n && got <= want + want / 100n, `${what}: got ${got}, expected ${want}`);
const stocks = (c: { aapl: { address: Hex }; nvda: { address: Hex } }) => [
  { address: c.aapl.address, symbol: 'AAPL', weightBps: 6000 },
  { address: c.nvda.address, symbol: 'NVDA', weightBps: 4000 },
];

describe('BagSteps: a chain in one transaction', () => {
  it('swaps ETH, lends a part, puts a part in a vault and buys a basket with the rest', async () => {
    const c = await setup();
    const p = await c.plan({ token: zeroAddress, amount: parseEther('1') }, [
      { kind: 'SWAP', token: c.usd.address, symbol: 'USDG' },
      { kind: 'LEND', shareBps: 3000 },
      { kind: 'VAULT', vault: c.vault.address, shareBps: 5000 },
      { kind: 'BUY', tokens: stocks(c) },
    ]);
    assert.equal(p.calls.length, 1); // ETH needs no approval
    assert.equal(p.left, null);
    await c.send(p);

    const [lent, inVault, aapl, nvda] = p.gains;
    near(await c.aave.read.supplied([c.usd.address, c.me]), lent.expected, 'lent');
    near(await c.vault.read.convertToAssets([await c.balance(c.vault, c.me)]), inVault.expected, 'vault');
    near(await c.balance(c.aapl, c.me), aapl.expected, 'AAPL');
    near(await c.balance(c.nvda, c.me), nvda.expected, 'NVDA');
    near(lent.expected * 7n / 3n, inVault.expected * 2n, 'half of what is left'); // 30%, then half of 70%
    await c.holdsNothing();
  });

  it('spends a token it was allowed to, and gives back what no step used', async () => {
    const c = await setup();
    await c.usd.write.mint([c.me, 1000n * 10n ** 6n]);
    const p = await c.plan({ token: c.usd.address, amount: 1000n * 10n ** 6n }, [{ kind: 'LEND', shareBps: 2500 }, { kind: 'SWAP', token: zeroAddress, symbol: 'ETH' }, { kind: 'BUY', tokens: stocks(c), shareBps: 5000 }]);
    assert.deepEqual(p.calls.map((x) => x.to), [c.usd.address, c.steps.address].map((a) => getAddress(a)));
    assert.equal(p.left!.token, zeroAddress);
    const before = await c.pub.getBalance({ address: c.me });
    await c.send(p);
    const gained = (await c.pub.getBalance({ address: c.me })) - before;
    assert.ok(gained > p.left!.minimum && gained <= p.left!.expected, 'the rest comes back as ETH, less gas');
    assert.equal(await c.usd.read.allowance([c.me, c.steps.address] as never), 0n);
    await c.holdsNothing();
  });

  it('quotes a step on the pools as the steps before it leave them', async () => {
    const c = await setup();
    const half = (shareBps?: number): LocalStep => ({ kind: 'BUY', tokens: [{ address: c.amkr.address, symbol: 'AMKR', weightBps: 10_000 }], shareBps });
    await c.usd.write.mint([c.me, 10n ** 11n]);
    const p = await c.plan({ token: c.usd.address, amount: 10n ** 11n }, [half(5000), half()], { maxImpactBps: 5000 });
    assert.ok(p.gains[1].expected < p.gains[0].expected);
    await c.send(p);
    near(await c.balance(c.amkr, c.me), p.gains[0].expected + p.gains[1].expected, 'AMKR');
  });

  it('a basket may hold the money itself', async () => {
    const c = await setup();
    const p = await c.plan({ token: zeroAddress, amount: E18 }, [{ kind: 'BUY', tokens: [{ address: c.weth.address, symbol: 'WETH', weightBps: 2500 }, { address: c.nvda.address, symbol: 'NVDA', weightBps: 7500 }] }]);
    await c.send(p);
    assert.equal(await c.balance(c.weth, c.me), E18 / 4n);
    near(await c.balance(c.nvda, c.me), p.gains[1].expected, 'NVDA');
    await c.holdsNothing();
  });
});

describe('BagSteps fails closed', () => {
  it('undoes every step when the last one cannot happen', async () => {
    const c = await setup();
    const p = await c.plan({ token: zeroAddress, amount: E18 / 10n }, [{ kind: 'BUY', tokens: stocks(c), shareBps: 5000 }, { kind: 'SWAP', token: c.usd.address, symbol: 'USDG' }, { kind: 'LEND' }]);
    await c.aave.write.setFull([true]);
    await assert.rejects(c.send(p), /51/);
    assert.equal(await c.balance(c.aapl, c.me), 0n);
    await c.holdsNothing();
  });

  it('calls no vault that was not fixed at deployment, and no Aave where there is none', async () => {
    const c = await setup();
    const other = await c.viem.deployContract('YieldVaultMock', [c.weth.address]);
    await assert.rejects(c.run([zeroAddress, E18, [c.raw({ kind: 3, vault: other.address })], true, FAR], E18), /BadStep/);
    const bare = await c.viem.deployContract('BagSteps', [c.composer.address, zeroAddress, []]);
    await assert.rejects(bare.write.run([zeroAddress, E18, [c.raw({ kind: 2 })], true, FAR] as never, { ...c.wallet, value: E18 } as never), /BadStep/);
  });

  it('refuses a missed minimum, an old order and malformed steps', async () => {
    const c = await setup();
    const hop = c.hop({ tokenOut: c.usd.address, fee: 500 });
    const good = c.raw({ trades: [c.swapTo(c.usd.address, [hop])] });
    const eth = (steps: object[], deadline = FAR) => c.run([zeroAddress, E18, steps, true, deadline], E18);
    await assert.rejects(eth([c.raw({ trades: [c.swapTo(c.usd.address, [hop], 10n ** 12n)] })]), /InsufficientOutput/);
    await assert.rejects(eth([c.raw({ trades: [c.swapTo(c.usd.address, [hop], 0n)] })]), /NoMinimum/);
    await assert.rejects(eth([good], 1n), /Expired/);
    await assert.rejects(eth([]), /NoSteps/);
    await assert.rejects(eth([good, good]), /ZeroAmount/); // the first one spends everything
    await assert.rejects(eth([{ ...good, bps: 10_001n }]), /BadStep/);
    await assert.rejects(eth([{ ...good, kind: 0, bps: 5000n }]), /BadStep/); // a partial swap would leave two kinds of money
    await assert.rejects(eth([c.raw({ trades: [c.swapTo(c.usd.address, [])] })]), /BadStep/); // no route, another token
    await assert.rejects(eth([c.raw({ trades: [] })]), /BadStep/);
    await assert.rejects(c.run([zeroAddress, E18, [good], true, FAR], 1n), /WrongNativeValue/);
    await assert.rejects(eth([c.raw({ kind: 0, trades: [c.swapTo(c.usd.address, [hop])] }), c.raw({ kind: 3, vault: c.vault.address, minShares: 10n ** 40n })]), /TooFewShares/);
  });

  it('never spends the allowance somebody else gave it, and takes no ETH by accident', async () => {
    const c = await setup();
    await c.usd.write.mint([c.victim.account.address, 10n ** 9n]);
    await c.victim.writeContract({ address: c.usd.address, abi: erc20Abi, functionName: 'approve', args: [c.steps.address, 10n ** 9n] } as never);
    await assert.rejects(c.run([c.usd.address, 10n ** 9n, [c.raw({ kind: 2 })], true, FAR]));
    assert.equal(await c.balance(c.usd, c.victim.account.address), 10n ** 9n);
    await assert.rejects(c.user.sendTransaction({ to: c.steps.address, value: 1n } as never), /UnexpectedNative/);
  });

  it('publishes the interface the app calls', async () => {
    const c = await setup();
    const own = c.steps.abi.find((x) => x.type === 'function' && x.name === 'run')!;
    const app = BAG_STEPS_ABI.find((x) => x.type === 'function')!;
    const shape = (inputs: readonly { name?: string; type: string; components?: readonly never[] }[]): unknown => inputs.map((x) => [x.name, x.type, x.components ? shape(x.components) : []]);
    assert.deepEqual(shape(app.inputs as never), shape(own.inputs as never));
  });
});
