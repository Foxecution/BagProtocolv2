import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, parseEther, toHex, zeroAddress, type Hex } from 'viem';
import { BAG_COMPOSER_ABI } from '../../lib/bag-composer/abi';
import { composePurchase, composeRebalance, composeSettlementRedeem, composeSweep } from '../../lib/bag-composer/compose';
import { V4_VENUE } from '../../lib/bag-composer/config';
import { BAG_COMPOSER_QUOTER_BYTECODE } from '../../lib/bag-composer/quoter-bytecode';
import { createRouteQuoter } from '../../lib/bag-composer/quoter';
import { findRoutes, HOP_GAS, LEG_GAS } from '../../lib/bag-composer/router';
import { E18, FAR, setup, V3_FACTORY, V3_POOL } from './helpers/composer-fixture';
import { toCompactSignature } from '../../lib/blockchain/redeem-settlement-eip712';

// -----------------------------------------------------------------------------
// BagComposer against the REAL Uniswap v3 factory/pools and v4 PoolManager (the
// bytecode Uniswap publishes on npm), on a local chain. The app's own engine
// (lib/bag-composer/) finds the routes and builds the transactions, so what is
// sent here is what a wallet would sign.
// -----------------------------------------------------------------------------

type Ctx = Awaited<ReturnType<typeof setup>>;
const base = (c: Ctx) => ({ chain: 'robinhood' as const, signerAddress: c.me, slippageBps: 100, apiKey: '' });
const leg = (t: { address: Hex }, weightBps: number, symbol: string) => ({ address: t.address, weightBps, symbol });
const rejects = (p: Promise<unknown>, pattern: RegExp) => assert.rejects(p, (e: Error) => pattern.test(`${e.message} ${JSON.stringify(e, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`) || assert.fail(e.message));

describe('BagComposer: the four flows, engine to chain', () => {
  it('buys a basket with a stablecoin in one transaction, paying out exactly what was quoted', async () => {
    const c = await setup();
    await c.usd.write.mint([c.me, 1000n * 10n ** 6n]);
    const built = await composePurchase(
      { ...base(c), inputTokenAddress: c.usd.address, inputAmountRaw: (1000n * 10n ** 6n).toString(), legs: [leg(c.aapl, 3333, 'AAPL'), leg(c.amkr, 3333, 'AMKR'), leg(c.weth, 3334, 'WETH')] },
      c.deps
    );
    assert.deepEqual(built.approvals.map((a) => [a.token, a.spender, a.amountRaw]), [[getAddress(c.usd.address), c.deps.composer, '1000000000']]);
    await c.send(built);
    assert.equal(await c.balance(c.usd, c.me), 0n);
    for (const [i, t] of [c.aapl, c.amkr, c.weth].entries()) assert.equal(await c.balance(t, c.me), c.amounts(built, `swap_${i}.amountOut`).expected);
    assert.equal(await c.pub.readContract({ address: c.usd.address, abi: erc20Abi, functionName: 'allowance', args: [c.me, c.composer.address] }), 0n);
    await c.holdsNothing();
  });

  it('buys with ETH, through a pool that only trades against native ETH', async () => {
    const c = await setup();
    const spend = parseEther('0.1');
    const built = await composePurchase({ ...base(c), inputTokenAddress: zeroAddress, inputAmountRaw: spend.toString(), legs: [leg(c.nvda, 5000, 'NVDA'), leg(c.amkr, 5000, 'AMKR')] }, c.deps);
    assert.equal(built.approvals.length, 0);
    assert.equal(built.transactionRequest.value, spend.toString());
    await c.send(built);
    assert.equal(await c.balance(c.nvda, c.me), c.amounts(built, 'swap_0.amountOut').expected);
    assert.equal(await c.balance(c.amkr, c.me), c.amounts(built, 'swap_1.amountOut').expected);
    await c.holdsNothing();
  });

  it('sells a basket into the stablecoin, and into native ETH', async () => {
    const c = await setup();
    const inputs = [{ address: c.aapl.address, amountRaw: E18.toString(), symbol: 'AAPL' }, { address: c.nvda.address, amountRaw: E18.toString(), symbol: 'NVDA' }];
    for (const t of [c.aapl, c.nvda]) await t.write.mint([c.me, 2n * E18]);
    const stable = await composeSweep({ ...base(c), inputs, outputTokenAddress: c.usd.address }, c.deps);
    await c.send(stable);
    assert.equal(await c.balance(c.usd, c.me), c.amounts(stable, 'sweep_0.amountOut').expected + c.amounts(stable, 'sweep_1.amountOut').expected);

    const eth = await composeSweep({ ...base(c), inputs, outputTokenAddress: c.usd.address, nativeOutput: true }, c.deps);
    const expected = c.amounts(eth, 'sweep_0.amountOut').expected + c.amounts(eth, 'sweep_1.amountOut').expected;
    for (const a of eth.approvals) await c.user.writeContract({ address: a.token as Hex, abi: erc20Abi, functionName: 'approve', args: [a.spender as Hex, BigInt(a.amountRaw)] } as never);
    const before = await c.pub.getBalance({ address: c.me });
    const r = await c.send({ ...eth, approvals: [] });
    assert.equal(await c.pub.getBalance({ address: c.me }), before + expected - r.gasUsed * r.effectiveGasPrice);
    await c.holdsNothing();
  });

  it('rebalances two tokens into two others through the stablecoin', async () => {
    const c = await setup();
    await c.aapl.write.mint([c.me, E18]);
    await c.nvda.write.mint([c.me, E18]);
    const built = await composeRebalance(
      {
        ...base(c),
        sells: [{ address: c.aapl.address, amountRaw: E18.toString(), symbol: 'AAPL' }, { address: c.nvda.address, amountRaw: E18.toString(), symbol: 'NVDA' }],
        buys: [leg(c.amkr, 6001, 'AMKR'), leg(c.weth, 3999, 'WETH')],
        hubTokenAddress: c.usd.address,
      },
      'HUB',
      c.deps
    );
    await c.send(built);
    for (const [j, t] of [c.amkr, c.weth].entries()) {
      const got = await c.balance(t, c.me);
      assert.ok(got >= c.amounts(built, `rb_buy_${j}.amountOut`).min, `buy ${j}`);
    }
    assert.equal(await c.balance(c.usd, c.me), 0n);
    await c.holdsNothing();
  });

  it('sells into the real RedeemSettlement, which pays the user and the creator', async () => {
    const c = await setup();
    const settlement = await c.viem.deployContract('RedeemSettlement', [c.usd.address, c.attestor.account.address, c.owner.account.address]);
    await c.aapl.write.mint([c.me, E18]);
    await c.usd.write.mint([c.me, 50n * 10n ** 6n]);
    // Somebody sent money to the settlement contract before: not part of this sale.
    await c.usd.write.mint([settlement.address, 777n * 10n ** 6n]);
    const deadline = 10n ** 11n;
    const message = {
      redemptionId: keccak256(toHex('r1')), user: getAddress(c.me), creator: getAddress(c.creator.account.address), rootCreator: zeroAddress as Hex,
      executor: c.deps.composer, contextHash: keccak256(toHex('ctx')), consumedBasis: 100n * 10n ** 6n, lossCarry: 0n, feeRateBps: 1000n, minUserProceeds: 1n, deadline,
    };
    const field = (name: string, type: string) => ({ name, type });
    const signature = await c.attestor.signTypedData({
      domain: { name: 'BagRedeemSettlement', version: '3', chainId: await c.pub.getChainId(), verifyingContract: settlement.address },
      types: { Settlement: [field('redemptionId', 'bytes32'), field('user', 'address'), field('creator', 'address'), field('rootCreator', 'address'), field('executor', 'address'), field('contextHash', 'bytes32'), field('consumedBasis', 'uint256'), field('lossCarry', 'uint256'), field('feeRateBps', 'uint256'), field('minUserProceeds', 'uint256'), field('deadline', 'uint256')] },
      primaryType: 'Settlement',
      message,
    } as never);
    const request = {
      ...base(c),
      inputs: [{ address: c.aapl.address, amountRaw: E18.toString(), symbol: 'AAPL' }, { address: c.usd.address, amountRaw: (50n * 10n ** 6n).toString(), symbol: 'USDG' }],
      outputTokenAddress: c.usd.address,
      settlementAddress: settlement.address,
      settle: { ...message, ...toCompactSignature(signature) },
    };
    const built = await composeSettlementRedeem(request, c.deps);
    assert.equal(built.userProxy, c.deps.composer);

    // Somebody else cannot use the user's signature: the contract always settles for its own caller.
    await rejects(c.victim.sendTransaction({ to: c.composer.address, data: built.transactionRequest.data as Hex } as never), /revert/);

    await c.send(built);
    const received = c.amounts(built, 'sweep_0.amountOut').expected + 50n * 10n ** 6n;
    const fee = ((received - 100n * 10n ** 6n) * 1000n) / 10000n;
    assert.equal(await c.balance(c.usd, c.creator.account.address), fee);
    assert.equal(await c.balance(c.usd, c.me), received - fee);
    assert.equal(await c.balance(c.usd, settlement.address), 777n * 10n ** 6n);
    await c.holdsNothing();
  });
});

describe('Route search on real pools', () => {
  it('splits an order across two pools and beats the best single one', async () => {
    const c = await setup();
    const swap = { tokenIn: getAddress(c.usd.address), tokenOut: getAddress(c.aapl.address), amountIn: 2000n * 10n ** 6n };
    const [split] = await findRoutes(c.deps.search, [swap]);
    const [single] = await findRoutes({ ...c.deps.search, maxParts: 1 }, [swap]);
    assert.ok(split!.parts.length >= 2);
    assert.ok(split!.amountOut > single!.amountOut, `${split!.amountOut} vs ${single!.amountOut}`);
    assert.equal(split!.parts.reduce((s, p) => s + p.amountIn, 0n), swap.amountIn);
    await c.usd.write.mint([c.me, swap.amountIn]);
    const built = await composePurchase({ ...base(c), inputTokenAddress: c.usd.address, inputAmountRaw: swap.amountIn.toString(), legs: [leg(c.aapl, 10000, 'AAPL')], maxPriceImpactBps: 5000 }, c.deps);
    await c.send(built);
    assert.equal(await c.balance(c.aapl, c.me), split!.amountOut);
  });

  it('reaches a token through another one when they share no pool', async () => {
    const c = await setup();
    const [plan] = await findRoutes(c.deps.search, [{ tokenIn: getAddress(c.nvda.address), tokenOut: getAddress(c.amkr.address), amountIn: E18 }]);
    assert.deepEqual(plan!.parts[0].hops.map((h) => h.tokenOut), [c.weth.address, c.usd.address, c.amkr.address].map((a) => getAddress(a)));
  });

  it('refuses a nearly empty pool, and drops a token nobody trades only when asked to', async () => {
    const c = await setup();
    await rejects(
      composePurchase({ ...base(c), inputTokenAddress: c.usd.address, inputAmountRaw: '25000000', legs: [leg(c.thin, 10000, 'THIN')] }, c.deps),
      /THIN: the price impact is/
    );
    const dead = await c.viem.deployContract('MockToken', ['DEAD', 'DEAD', 18]);
    const inputs = [{ address: dead.address, amountRaw: '1000', symbol: 'DEAD' }, { address: c.amkr.address, amountRaw: E18.toString(), symbol: 'AMKR' }];
    await rejects(composeSweep({ ...base(c), inputs, outputTokenAddress: c.usd.address }, c.deps), /DEAD: no pool/);
    const kept = await composeSweep({ ...base(c), inputs, outputTokenAddress: c.usd.address, skipUnroutable: true }, c.deps);
    assert.deepEqual(kept.kept.map((k) => k.symbol), ['AMKR']);
    assert.deepEqual(kept.skipped?.map((k) => k.symbol), ['DEAD']);
  });

  it('quotes legs that meet in a pool the way they will execute, so the basket does not miss its own minimum', async () => {
    const c = await setup();
    const spend = parseEther('40');
    const request = { ...base(c), inputTokenAddress: zeroAddress, inputAmountRaw: spend.toString(), legs: [leg(c.usd, 7500, 'USDG'), leg(c.amkr, 2500, 'AMKR')], maxPriceImpactBps: 5000 };
    const built = await composePurchase(request, c.deps);

    // Planned one by one, the second leg expects more than the first one leaves in the pools.
    const alone = await composePurchase({ ...request, inputAmountRaw: parseEther('10').toString(), legs: [leg(c.amkr, 10000, 'AMKR')] }, c.deps);
    assert.ok(c.amounts(built, 'swap_1.amountOut').expected < c.amounts(alone, 'swap_0.amountOut').min, 'the legs do not meet in this test');

    await c.send(built);
    for (const [i, t] of [c.usd, c.amkr].entries()) {
      const { expected } = c.amounts(built, `swap_${i}.amountOut`);
      const off = (await c.balance(t, c.me)) - expected;
      // Pools round each swap by one unit, and one unit of a 6-decimal stablecoin on the way is many of an 18-decimal token.
      assert.ok((off < 0n ? -off : off) <= expected / 10n ** 6n + 10n, `leg ${i} is off by ${off} of ${expected}`);
    }
    await c.holdsNothing();
  });

  it('prices an extra route at the gas it takes on chain', async () => {
    const c = await setup();
    const wallet = { account: c.user.account };
    await c.usd.write.mint([c.me, 10n ** 12n]);
    await c.user.writeContract({ address: c.usd.address, abi: erc20Abi, functionName: 'approve', args: [c.composer.address, 10n ** 12n] } as never);
    const v3 = { tokenIn: c.usd.address, amountIn: 10n ** 6n, tokenOut: c.aapl.address, minOut: 1n, hops: [c.hop({ tokenOut: c.aapl.address, fee: 3000 })] };
    const v4 = { ...v3, hops: [c.hop({ venue: V4_VENUE, tokenOut: c.aapl.address, fee: 3000, tickSpacing: 60 })] };
    const two = { ...v3, tokenOut: c.weth.address, hops: [c.hop({ tokenOut: c.weth.address, fee: 500 })] };
    const gas = async (...legs: object[]) => {
      const hash = await c.composer.write.swap([legs, FAR] as never, wallet as never);
      return Number((await c.pub.waitForTransactionReceipt({ hash })).gasUsed);
    };
    await gas(two, v3, v4); // first use of every slot
    const one = await gas(two);
    const extra = { v3: (await gas(two, v3)) - one, v4: (await gas(two, v4)) - one };
    const longer = { ...v3, tokenOut: c.weth.address, hops: [...v3.hops, c.hop({ tokenOut: c.usd.address, fee: 3000 }), ...two.hops] };
    const three = (await gas(two, longer)) - one;
    const assumedThree = LEG_GAS + 3 * HOP_GAS.v3;
    assert.ok(Math.abs(three - assumedThree) < assumedThree * 0.15, `three pools: ${three} gas, assumed ${assumedThree}`);
    for (const kind of ['v3', 'v4'] as const) {
      const assumed = LEG_GAS + HOP_GAS[kind];
      assert.ok(Math.abs(extra[kind] - assumed) < assumed * 0.15, `${kind}: ${extra[kind]} gas, assumed ${assumed}`);
    }
  });

  it('uses a pool looked up by tick spacing', async () => {
    const c = await setup();
    await c.slipstream.write.set([c.thin.address, c.usd.address, 200, c.slipPool]);
    const quote = createRouteQuoter(c.pub, c.venues);
    const [byFee, bySpacing] = await quote([
      { tokenIn: c.usd.address, amountIn: 1000n, hops: [c.hop({ tokenOut: c.thin.address, fee: 10000 })] },
      { tokenIn: c.usd.address, amountIn: 1000n, hops: [c.hop({ venue: 1, tokenOut: c.thin.address, tickSpacing: 200 })] },
    ]);
    assert.ok(byFee > 0n);
    assert.equal(bySpacing, byFee);
    await c.usd.write.mint([c.me, 1000n]);
    await c.user.writeContract({ address: c.usd.address, abi: erc20Abi, functionName: 'approve', args: [c.composer.address, 1000n] } as never);
    await c.composer.write.swap([[{ tokenIn: c.usd.address, amountIn: 1000n, tokenOut: c.thin.address, minOut: bySpacing, hops: [c.hop({ venue: 1, tokenOut: c.thin.address, tickSpacing: 200 })] }], FAR], { account: c.user.account });
    assert.equal(await c.balance(c.thin, c.me), bySpacing);
  });

  it('ships the quoter that the contracts compile to', () => {
    const artifact = JSON.parse(readFileSync('artifacts/contracts/composer/BagComposerQuoter.sol/BagComposerQuoter.json', 'utf8')) as { bytecode: string };
    assert.equal(BAG_COMPOSER_QUOTER_BYTECODE, artifact.bytecode, 'run scripts/build-composer-quoter-bytecode.ts');
  });
});

describe('BagComposer fails closed', () => {
  const usdToAapl = (c: Ctx, over: object = {}) => ({ tokenIn: c.usd.address, amountIn: 10n ** 6n, tokenOut: c.aapl.address, minOut: 1n, hops: [c.hop({ tokenOut: c.aapl.address, fee: 3000 })], ...over });
  const funded = async () => {
    const c = await setup();
    await c.usd.write.mint([c.me, 10n ** 12n]);
    await c.user.writeContract({ address: c.usd.address, abi: erc20Abi, functionName: 'approve', args: [c.composer.address, 10n ** 12n] } as never);
    const swap = (legs: object[], deadline = FAR, value = 0n) => c.composer.write.swap([legs, deadline] as never, { account: c.user.account, value } as never);
    return { c, swap };
  };

  it('reverts the whole basket when one leg misses its minimum, and moves nothing', async () => {
    const { c, swap } = await funded();
    await rejects(swap([usdToAapl(c), usdToAapl(c, { minOut: E18 })]), /InsufficientOutput/);
    assert.equal(await c.balance(c.usd, c.me), 10n ** 12n);
    assert.equal(await c.balance(c.aapl, c.me), 0n);
  });

  it('refuses expired, empty, unprotected and malformed orders', async () => {
    const { c, swap } = await funded();
    await rejects(swap([usdToAapl(c)], 1n), /Expired/);
    await rejects(swap([]), /NoLegs/);
    await rejects(swap([usdToAapl(c, { minOut: 0n })]), /NoMinimum/);
    await rejects(swap([usdToAapl(c, { amountIn: 0n })]), /ZeroAmount/);
    await rejects(swap([usdToAapl(c, { hops: [] })]), /BadRoute/);
    await rejects(swap([usdToAapl(c, { tokenOut: c.nvda.address })]), /BadRoute/);
    await rejects(swap([usdToAapl(c, { hops: [c.hop({ venue: 7, tokenOut: c.aapl.address })] })]), /UnknownVenue/);
    await rejects(swap([usdToAapl(c, { hops: [c.hop({ tokenOut: c.aapl.address, fee: 123 })] })]), /PoolNotFound/);
    await rejects(swap([usdToAapl(c, { hops: [c.hop({ venue: V4_VENUE, nativeEth: true, tokenOut: c.aapl.address, fee: 3000, tickSpacing: 60 })] })]), /NativeSideMissing/);
  });

  it('takes exactly the ETH the order spends and accepts none by accident', async () => {
    const { c, swap } = await funded();
    await rejects(swap([usdToAapl(c)], FAR, 1n), /WrongNativeValue/);
    await rejects(c.user.sendTransaction({ to: c.composer.address, value: 1n } as never), /UnexpectedNative|revert/);
  });

  it('gives a standing approval to nobody: only the caller’s own tokens can be spent', async () => {
    const { c } = await funded(); // the user has an open approval to the composer
    await rejects(c.composer.write.swap([[usdToAapl(c)], FAR] as never, { account: c.victim.account } as never), /revert|Insufficient/);
    // A forged callback asking the composer to pay from its balance or anyone's.
    const hopType = [{ type: 'address' }, { type: 'tuple', components: [{ type: 'uint8', name: 'venue' }, { type: 'bool', name: 'nativeEth' }, { type: 'address', name: 'tokenOut' }, { type: 'uint24', name: 'fee' }, { type: 'int24', name: 'tickSpacing' }, { type: 'address', name: 'hooks' }] }] as const;
    const data = encodeAbiParameters(hopType, [c.usd.address, c.hop({ tokenOut: c.aapl.address, fee: 3000 })] as never);
    await rejects(c.composer.write.uniswapV3SwapCallback([1n, 1n, data], { account: c.victim.account } as never), /NotPool/);
    await rejects(c.composer.write.unlockCallback(['0x'], { account: c.victim.account } as never), /NotPoolManager/);
    assert.equal(await c.balance(c.usd, c.me), 10n ** 12n);
  });

  it('refuses a pool that runs dry instead of leaving the rest behind', async () => {
    const c = await setup();
    // A pool with liquidity in a narrow range only.
    const [a, b] = [await c.viem.deployContract('MockToken', ['A', 'A', 18]), await c.viem.deployContract('MockToken', ['B', 'B', 18])];
    const lp = await c.viem.deployContract('TestLiquidity', [c.manager]);
    for (const t of [a, b]) await t.write.mint([lp.address, E18 * 1000n]);
    await a.write.mint([c.me, E18 * 1000n]);
    await c.owner.writeContract({ address: c.v3, abi: V3_FACTORY.abi, functionName: 'createPool', args: [a.address, b.address, 3000] } as never);
    const pool = (await c.pub.readContract({ address: c.v3, abi: V3_FACTORY.abi, functionName: 'getPool', args: [a.address, b.address, 3000] } as never)) as Hex;
    await c.owner.writeContract({ address: pool, abi: V3_POOL.abi, functionName: 'initialize', args: [1n << 96n] } as never);
    await lp.write.addV3([pool, -60, 60, E18]);
    const order = { tokenIn: a.address, amountIn: E18 * 1000n, tokenOut: b.address, minOut: 1n, hops: [c.hop({ tokenOut: b.address, fee: 3000 })] };
    assert.deepEqual(await createRouteQuoter(c.pub, c.venues)([order]), [0n]);
    await c.user.writeContract({ address: a.address, abi: erc20Abi, functionName: 'approve', args: [c.composer.address, order.amountIn] } as never);
    await rejects(c.composer.write.swap([[order], FAR] as never, { account: c.user.account } as never), /PartialFill/);
  });

  it('cannot be re-entered while it pays out ETH', async () => {
    const c = await setup();
    const attacker = await c.viem.deployContract('TestReentrantReceiver', []);
    const order = { tokenIn: zeroAddress, amountIn: parseEther('0.01'), tokenOut: c.usd.address, minOut: 1n, hops: [c.hop({ tokenOut: c.usd.address, fee: 500 })] };
    const buy = encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [[order], FAR] });
    await attacker.write.run([c.composer.address, buy], { value: order.amountIn } as never);
    const got = await c.balance(c.usd, attacker.address);
    await attacker.write.run([c.usd.address, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [c.composer.address, got] })]);
    const half = { tokenIn: c.usd.address, amountIn: got / 2n, tokenOut: zeroAddress, minOut: 1n, hops: [c.hop({ tokenOut: c.weth.address, fee: 500 })] };
    const sell = encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [[half], FAR] });
    await attacker.write.arm([c.composer.address, sell]);
    await attacker.write.run([c.composer.address, sell]);
    assert.equal(await attacker.read.reentered(), false);
    assert.equal(await c.balance(c.usd, attacker.address), got - got / 2n);
    await c.holdsNothing();
  });

  it('insists that rebalance shares are whole', async () => {
    const { c } = await funded();
    const share = (bps: bigint) => ({ bps, tokenOut: c.amkr.address, minOut: 1n, hops: [c.hop({ venue: V4_VENUE, tokenOut: c.amkr.address, fee: 10000, tickSpacing: 200 })] });
    await c.aapl.write.mint([c.me, E18]);
    await c.user.writeContract({ address: c.aapl.address, abi: erc20Abi, functionName: 'approve', args: [c.composer.address, E18] } as never);
    const sell = { tokenIn: c.aapl.address, amountIn: E18, tokenOut: c.usd.address, minOut: 1n, hops: [c.hop({ tokenOut: c.usd.address, fee: 3000 })] };
    await rejects(c.composer.write.rebalance([[sell], c.usd.address, [share(5000n), share(4000n)], FAR] as never, { account: c.user.account } as never), /SharesNotWhole/);
  });
});
