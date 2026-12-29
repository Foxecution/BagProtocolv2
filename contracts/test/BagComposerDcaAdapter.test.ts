import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { encodeAbiParameters, zeroAddress, type Hex } from 'viem';
import { BAG_COMPOSER_ROUTE, composerRouteData, composerRouteFinder, type ComposerPart } from '../../lib/dca/composer-route';
import { compositionHash, setup, USDG } from './helpers/dca-fixture';
import { setup as realComposer } from './helpers/composer-fixture';

// BagComposerDcaAdapter against a mock of BagComposer's ABI, and a full DCA run through it.

const hop = (tokenOut: Hex, o: Partial<ComposerPart['hops'][number]> = {}) => ({ venue: 0, nativeEth: false, tokenOut, fee: 3000, tickSpacing: 0, hooks: zeroAddress as Hex, ...o });

async function composerSetup() {
  const c = await setup();
  const weth = await c.viem.deployContract('DcaToken', ['Wrapped', 'WETH', 18]);
  const composer = await c.viem.deployContract('DcaMockBagComposer', []);
  const adapter = await c.viem.deployContract('BagComposerDcaAdapter', [composer.address, [weth.address]]);
  for (const [t, price] of [[c.nvda, 200], [c.tsla, 400]] as const) {
    await composer.write.set([t.address, USDG(price)]);
    await t.write.mint([composer.address, 10n ** 30n]);
  }
  const asOwner = await c.viem.getContractAt('BagComposerDcaAdapter', adapter.address, { client: { wallet: c.owner } });
  await c.usdgAsOwner.write.approve([adapter.address, USDG(100)]);
  const swap = (parts: ComposerPart[], o: { amount?: bigint; min?: bigint; data?: Hex; to?: Hex } = {}) =>
    asOwner.write.swapExactIn([c.usdg.address, c.nvda.address, o.amount ?? USDG(10), o.min ?? 1n, o.to ?? c.recipient.account.address, o.data ?? composerRouteData(parts)]);
  return { c, weth, composer, adapter, swap };
}

describe('BagComposerDcaAdapter', () => {
  it('buys through several parts and hops, pays only the recipient, keeps nothing and leaves no approval', async () => {
    const { c, weth, composer, adapter, swap } = await composerSetup();
    const n = c.nvda.address;
    await c.usdg.write.mint([adapter.address, 7n]); // sent by a stranger: never used
    await c.nvda.write.mint([adapter.address, 9n]);
    await swap([{ amountIn: USDG(4), hops: [hop(n)] }, { amountIn: USDG(6), hops: [hop(weth.address), hop(n, { venue: 255, nativeEth: true })] }]);
    assert.equal(await c.bal(c.nvda, c.recipient.account.address), 5n * 10n ** 16n);
    assert.equal(await c.bal(c.usdg, adapter.address), 7n);
    assert.equal(await c.bal(c.nvda, adapter.address), 9n);
    assert.equal(await c.usdg.read.allowance([adapter.address, composer.address]), 0n);
  });

  it('refuses hooks, tokens in between that are not on its list, wrong ends, wrong sums and malformed routes', async () => {
    const { c, weth, composer, adapter, swap } = await composerSetup();
    const n = c.nvda.address;
    const all = USDG(10);
    const cases: [ComposerPart[], RegExp][] = [
      [[{ amountIn: all, hops: [hop(n, { venue: 255, hooks: c.other.account.address })] }], /HookNotAllowed/],
      [[{ amountIn: all, hops: [hop(c.tsla.address), hop(n)] }], /IntermediateNotAllowed/],
      [[{ amountIn: all, hops: [hop(weth.address)] }], /InvalidSwap/],
      [[{ amountIn: all, hops: [] }], /InvalidSwap/],
      [[{ amountIn: all, hops: [hop(weth.address), hop(weth.address), hop(weth.address), hop(n)] }], /InvalidSwap/],
      [[{ amountIn: all - 1n, hops: [hop(n)] }], /InvalidSwap/],
      [[], /InvalidSwap/],
      [Array.from({ length: 5 }, () => ({ amountIn: USDG(2), hops: [hop(n)] })), /InvalidSwap/],
    ];
    for (const [parts, re] of cases) await assert.rejects(swap(parts), re);
    const ok = [{ amountIn: all, hops: [hop(n)] }];
    await assert.rejects(swap(ok, { data: '0x1234' }));
    await assert.rejects(swap(ok, { min: 6n * 10n ** 16n }), /OutputBelowMinimum/);
    await assert.rejects(swap(ok, { min: 0n }), /InvalidSwap/);
    await assert.rejects(swap(ok, { to: composer.address }), /InvalidSwap/);
    await composer.write.setConsume([9_999n]);
    await assert.rejects(swap(ok), /InputNotFullySpent/);
    assert.equal(await c.bal(c.usdg, adapter.address), 0n);
  });

  it('a whole DCA run goes through it', async () => {
    const { c, weth, composer, adapter } = await composerSetup();
    const executor = await c.viem.deployContract('BagDcaExecutor', [c.bagFactory.address, c.registry.address, adapter.address, 'robinhood']);
    const domain = { ...c.domain, verifyingContract: executor.address };
    const a = { ...c.auth, route: { adapter: adapter.address, swapRouter: composer.address } };
    assert.equal(compositionHash('robinhood', a.assets), a.bag.compositionHash);
    const { DCA_TYPES } = await import('./helpers/dca-types');
    const sig = await c.owner.signTypedData({ account: c.owner.account, domain, types: DCA_TYPES, primaryType: 'DcaAuthorization', message: a });
    await c.usdgAsOwner.write.approve([executor.address, USDG(50)]);
    await c.at(a.schedule.startsAt + 1n);
    const routes = a.assets.map((x) => composerRouteData([{ amountIn: USDG(5), hops: [hop(weth.address), hop(x.asset)] }]));
    await executor.write.execute([a, { authorizationId: (await executor.read.authorizationIdOf([a])) as Hex, window: 0n, deadline: a.schedule.startsAt + 60n, routes, minOutFloors: [] }, sig], { account: c.keeper.account });
    assert.equal(await c.bal(c.nvda, a.recipient), 25n * 10n ** 15n);
    assert.equal(await c.bal(c.tsla, a.recipient), 125n * 10n ** 14n);
    assert.equal(await c.bal(c.usdg, executor.address), 0n);
  });

  it('trades through the real BagComposer over real Uniswap v3 and v4 pools, on the routes the app finds', async () => {
    const c = await realComposer();
    const adapter = await c.viem.deployContract('BagComposerDcaAdapter', [c.composer.address, [c.weth.address, c.usd.address]]);
    const routes = composerRouteFinder(c.deps.search);
    const trade = async (tokenIn: { address: Hex; write: any }, tokenOut: { address: Hex }, amountIn: bigint) => {
      await tokenIn.write.mint([c.me, amountIn]);
      await tokenIn.write.approve([adapter.address, amountIn], { account: c.user.account });
      const quote = (await routes(tokenIn.address, tokenOut.address, amountIn))!;
      const before = await c.balance(tokenOut, c.me);
      await adapter.write.swapExactIn([tokenIn.address, tokenOut.address, amountIn, quote.amountOut, c.me, quote.routeData], { account: c.user.account });
      assert.equal((await c.balance(tokenOut, c.me)) - before, quote.amountOut);
      for (const t of [tokenIn, tokenOut]) assert.equal(await c.balance(t, adapter.address), 0n);
    };
    await trade(c.usd, c.aapl, USDG(20_000)); // worth splitting between two pools
    await trade(c.usd, c.nvda, USDG(1000)); // only through ETH
    await trade(c.nvda, c.usd, 10n ** 18n); // a rebalance sells too
    await c.holdsNothing();
  });

  it('its swap ABI is BagComposer’s own', { skip: !existsSync('contracts/composer/BagComposer.sol') && 'BagComposer is not on this branch' }, async () => {
    const { artifacts } = await import('hardhat');
    const pick = (abi: readonly any[]) => JSON.stringify(abi.find((e) => e.name === 'swap').inputs, (k, v) => (k === 'internalType' ? undefined : v));
    const mine = await artifacts.readArtifact('contracts/dca/BagComposerDcaAdapter.sol:IBagComposerSwap');
    const theirs = await artifacts.readArtifact('BagComposer');
    assert.equal(pick(mine.abi as any), pick(theirs.abi as any));
    assert.ok(encodeAbiParameters(BAG_COMPOSER_ROUTE, [[]]).length > 2);
  });
});
