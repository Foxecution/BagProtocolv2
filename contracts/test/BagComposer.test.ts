import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { network } from 'hardhat';
import { encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, parseEther, toHex, zeroAddress, type Hex, type PublicClient } from 'viem';
import type { Hop } from '../../lib/bag-composer/abi';
import { BAG_COMPOSER_ABI } from '../../lib/bag-composer/abi';
import { composePurchase, composeRebalance, composeSettlementRedeem, composeSweep, type ComposeDeps } from '../../lib/bag-composer/compose';
import { V4_VENUE, type ComposerVenues } from '../../lib/bag-composer/config';
import { BAG_COMPOSER_QUOTER_BYTECODE } from '../../lib/bag-composer/quoter-bytecode';
import { constructorArgs, createRouteQuoter } from '../../lib/bag-composer/quoter';
import { findRoutes } from '../../lib/bag-composer/router';
import { toCompactSignature } from '../../lib/blockchain/redeem-settlement-eip712';

// -----------------------------------------------------------------------------
// BagComposer against the REAL Uniswap v3 factory/pools and v4 PoolManager (the
// bytecode Uniswap publishes on npm), on a local chain. The app's own engine
// (lib/bag-composer/) finds the routes and builds the transactions, so what is
// sent here is what a wallet would sign.
// -----------------------------------------------------------------------------

const require = createRequire(import.meta.url);
const V3_FACTORY = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json') as { abi: never[]; bytecode: Hex };
const V3_POOL = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json') as { abi: never[]; bytecode: Hex };
const V4_MANAGER = JSON.parse(readFileSync('node_modules/@uniswap/v4-core/out/PoolManager.sol/PoolManager.json', 'utf8')) as { abi: never[]; bytecode: { object: Hex } };

const E18 = 10n ** 18n;
const FAR = 10n ** 12n;
const SPACING: Record<number, number> = { 500: 10, 3000: 60, 10000: 200 };
const sqrt = (n: bigint) => {
  let x = n;
  for (let y = (x + 1n) / 2n; y < x; y = (x + n / x) / 2n) x = y;
  return x;
};

async function setup() {
  const { viem } = await network.connect();
  const pub = (await viem.getPublicClient()) as unknown as PublicClient;
  const [owner, user, victim, attestor, creator] = await viem.getWalletClients();
  const deploy = async (abi: never[], bytecode: Hex, args: unknown[]) => {
    const hash = await owner.deployContract({ abi, bytecode, args } as never);
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const weth = await viem.deployContract('TestWETH', []);
  const token = (symbol: string, decimals = 18) => viem.deployContract('MockToken', [symbol, symbol, decimals]);
  const usd = await token('USDG', 6);
  const [aapl, nvda, amkr, thin] = [await token('AAPL'), await token('NVDA'), await token('AMKR'), await token('THIN')];
  const v3 = await deploy(V3_FACTORY.abi, V3_FACTORY.bytecode, []);
  const manager = await deploy(V4_MANAGER.abi, V4_MANAGER.bytecode.object, [owner.account.address]);
  const slipstream = await viem.deployContract('TestTickSpacingFactory', []);
  const lp = await viem.deployContract('TestLiquidity', [manager]);
  await owner.sendTransaction({ to: lp.address, value: parseEther('2000') } as never);
  await owner.writeContract({ address: weth.address, abi: weth.abi, functionName: 'deposit', value: parseEther('2000') } as never);
  await weth.write.transfer([lp.address, parseEther('2000')]);
  for (const t of [usd, aapl, nvda, amkr, thin]) await t.write.mint([lp.address, 10n ** 30n]);

  /** `priceB`: how much of b one raw unit of a is worth, as a [numerator, denominator] pair. Full-range liquidity. */
  const price = (a: string, b: string, [n, d]: [bigint, bigint]) => (BigInt(a) < BigInt(b) ? sqrt((n << 192n) / d) : sqrt((d << 192n) / n));
  const range = (spacing: number) => Math.floor(887272 / spacing) * spacing;
  const pool3 = async (a: Hex, b: Hex, fee: number, ratio: [bigint, bigint], liquidity: bigint) => {
    await owner.writeContract({ address: v3, abi: V3_FACTORY.abi, functionName: 'createPool', args: [a, b, fee] } as never);
    const pool = (await pub.readContract({ address: v3, abi: V3_FACTORY.abi, functionName: 'getPool', args: [a, b, fee] } as never)) as Hex;
    await owner.writeContract({ address: pool, abi: V3_POOL.abi, functionName: 'initialize', args: [price(a, b, ratio)] } as never);
    await lp.write.addV3([pool, -range(SPACING[fee]), range(SPACING[fee]), liquidity]);
    return pool;
  };
  const pool4 = async (a: Hex, b: Hex, fee: number, tickSpacing: number, ratio: [bigint, bigint], liquidity: bigint) => {
    const [currency0, currency1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
    const key = { currency0, currency1, fee, tickSpacing, hooks: zeroAddress };
    await owner.writeContract({ address: manager, abi: V4_MANAGER.abi, functionName: 'initialize', args: [key, price(a, b, ratio)] } as never);
    await lp.write.addV4([key, -range(tickSpacing), range(tickSpacing), liquidity]);
  };

  // ETH 4000 USDG, AAPL 250, NVDA 200, AMKR 50, THIN 10. USDG has 6 decimals.
  const usdPer = (p: bigint): [bigint, bigint] => [p * 10n ** 6n, E18];
  const D = 10n ** 17n; // deep
  await pool3(weth.address, usd.address, 500, usdPer(4000n), D);
  await pool4(zeroAddress, usd.address, 500, 10, usdPer(4000n), D);
  await pool3(aapl.address, usd.address, 3000, usdPer(250n), D / 100n); // two pools of similar depth: worth splitting
  await pool4(aapl.address, usd.address, 3000, 60, usdPer(250n), D / 100n);
  await pool4(nvda.address, zeroAddress, 3000, 60, [200n, 4000n], 10n ** 21n); // only against native ETH
  await pool4(amkr.address, usd.address, 10000, 200, usdPer(50n), D); // v4 only, like most stock tokens
  const slipPool = await pool3(thin.address, usd.address, 10000, usdPer(10n), 10n ** 12n); // almost empty

  const venues: ComposerVenues = {
    weth: getAddress(weth.address),
    stable: getAddress(usd.address),
    poolManager: manager,
    factories: [
      { name: 'uniswap-v3', factory: v3, byTickSpacing: false, tiers: [500, 3000, 10000] },
      { name: 'slipstream', factory: slipstream.address, byTickSpacing: true, tiers: [200] },
    ],
  };
  const composer = await viem.deployContract('BagComposer', constructorArgs(venues) as never);
  const deps: ComposeDeps = {
    client: pub,
    composer: getAddress(composer.address),
    search: { chain: 'robinhood', venues, quote: createRouteQuoter(pub, venues) },
    now: () => Date.now() + 3_600_000,
    referenceImpactBps: async () => null,
  };
  const tokens = [usd, aapl, nvda, amkr, thin, weth];
  const balance = (t: { address: Hex }, who: Hex) => pub.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const holdsNothing = async () => {
    for (const t of tokens) assert.equal(await balance(t, composer.address), 0n);
    assert.equal(await pub.getBalance({ address: composer.address }), 0n);
  };
  const send = async (built: Awaited<ReturnType<typeof composePurchase>>) => {
    for (const a of built.approvals) await user.writeContract({ address: a.token as Hex, abi: erc20Abi, functionName: 'approve', args: [a.spender as Hex, BigInt(a.amountRaw)] } as never);
    const hash = await user.sendTransaction({ to: built.transactionRequest.to as Hex, data: built.transactionRequest.data as Hex, value: BigInt(built.transactionRequest.value) } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return receipt;
  };
  const amounts = (built: Awaited<ReturnType<typeof composePurchase>>, port: string) => {
    const o = built.outputs[port] as unknown as { amount: { estimate: { value: bigint }; minimum: { value: bigint } } };
    return { expected: o.amount.estimate.value, min: o.amount.minimum.value };
  };
  const me = user.account.address;
  const hop = (h: Partial<Hop>): Hop => ({ venue: 0, nativeEth: false, tokenOut: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress, ...h });
  return { viem, pub, owner, user, victim, attestor, creator, weth, usd, aapl, nvda, amkr, thin, composer, manager, slipstream, slipPool, v3, venues, deps, balance, holdsNothing, send, amounts, me, hop };
}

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
    const deadline = 10n ** 11n;
    const message = {
      redemptionId: keccak256(toHex('r1')), user: getAddress(c.me), creator: getAddress(c.creator.account.address), rootCreator: zeroAddress as Hex,
      executor: c.deps.composer, contextHash: keccak256(toHex('ctx')), consumedBasis: 100n * 10n ** 6n, lossCarry: 0n, feeRateBps: 1000n, minUserProceeds: 1n, deadline,
    };
    const field = (name: string, type: string) => ({ name, type });
    const signature = await c.attestor.signTypedData({
      domain: { name: 'BagRedeemSettlement', version: '2', chainId: await c.pub.getChainId(), verifyingContract: settlement.address },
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
