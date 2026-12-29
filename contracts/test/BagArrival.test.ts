import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { network } from 'hardhat';
import { encodeAbiParameters, keccak256, toHex, zeroAddress, type Hex } from 'viem';

// BagArrival with the real BagComposer on real Uniswap v3 pools (the bytecode Uniswap publishes on npm).
const require = createRequire(import.meta.url);
const V3_FACTORY = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json') as { abi: never[]; bytecode: Hex };
const V3_POOL = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json') as { abi: never[]; bytecode: Hex };

const USD = 10n ** 6n;
const PAID = 100n * USD;
const Q96 = 2n ** 96n;

async function setup() {
  const { viem, networkHelpers } = await network.connect();
  const pub = await viem.getPublicClient();
  const [deployer, owner, stranger] = await viem.getWalletClients();
  const weth = await viem.deployContract('TestWETH', []);
  const token = (s: string) => viem.deployContract('MockToken', [s, s, 6]);
  const [usdc, aaa, bbb] = [await token('USDC'), await token('AAA'), await token('BBB')];
  const factoryHash = await deployer.deployContract({ abi: V3_FACTORY.abi, bytecode: V3_FACTORY.bytecode, args: [] } as never);
  const factory = (await pub.waitForTransactionReceipt({ hash: factoryHash })).contractAddress!;
  const lp = await viem.deployContract('TestLiquidity', [zeroAddress]);
  for (const t of [usdc, aaa, bbb]) await t.write.mint([lp.address, 10n ** 30n]);
  /** A deep 1:1 pool. */
  const open = async (a: Hex, b: Hex, liquidity = 10n ** 13n) => {
    const pair = [a, b, 3000];
    await deployer.writeContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'createPool', args: pair } as never);
    const pool = (await pub.readContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'getPool', args: pair } as never)) as Hex;
    await deployer.writeContract({ address: pool, abi: V3_POOL.abi, functionName: 'initialize', args: [Q96] } as never);
    if (liquidity) await lp.write.addV3([pool, -887220, 887220, liquidity]);
  };
  for (const t of [aaa, bbb]) await open(usdc.address, t.address);
  /** Pools of WETH with USDC and AAA. */
  const addPool = async (w: { address: Hex }) => {
    const funded = await viem.getContractAt('TestWETH', w.address);
    await funded.write.deposit({ value: 10n ** 15n });
    await funded.write.transfer([lp.address, 10n ** 15n]);
    for (const t of [usdc, aaa]) await open(w.address, t.address);
  };
  // A pool with no liquidity at all.
  const empty = await token('EMPTY');
  await open(usdc.address, empty.address, 0n);
  const composer = await viem.deployContract('BagComposer', [weth.address, zeroAddress, [{ factory, byTickSpacing: false }]]);
  const arrival = await viem.deployContract('BagArrival', [composer.address]);
  const share = (t: { address: Hex }, bps: bigint, minOut = (PAID * bps * 98n) / 1_000_000n) => ({
    bps, tokenOut: t.address, minOut,
    hops: t.address === usdc.address ? [] : [{ venue: 0, nativeEth: false, tokenOut: t.address, fee: 3000, tickSpacing: 0, hooks: zeroAddress as Hex }],
  });
  const deadline = BigInt(await networkHelpers.time.latest()) + 3600n;
  const order = {
    owner: owner.account.address, tokenIn: usdc.address, minAmountIn: 99n * USD,
    shares: [share(aaa, 5000n), share(bbb, 3000n), share(usdc, 2000n)], deadline, nonce: toHex(7, { size: 32 }),
  };
  type Order = typeof order;
  /** Money reaches the order's address before any contract exists there. */
  const arrive = async (o: Order = order, amount = PAID) => {
    const vault = await arrival.read.addressOf([o]);
    assert.equal(await pub.getCode({ address: vault }), undefined);
    await usdc.write.mint([vault, amount]);
    return vault;
  };
  const execute = (o: Order = order) => arrival.write.execute([o], { account: stranger.account });
  const me = owner.account.address;
  return { viem, networkHelpers, pub, owner, stranger, usdc, aaa, bbb, empty, composer, arrival, share, order, arrive, execute, me, addPool };
}

const error = (p: Promise<unknown>, name: string) => assert.rejects(p, (e: Error) => e.message.includes(name) || assert.fail(e.message));

describe('BagArrival', () => {
  it('lets a stranger deliver the basket to the owner, who signs nothing', async () => {
    const c = await setup();
    const vault = await c.arrive();
    await c.execute();
    assert.ok((await c.aaa.read.balanceOf([c.me])) >= c.order.shares[0].minOut);
    assert.ok((await c.bbb.read.balanceOf([c.me])) >= c.order.shares[1].minOut);
    assert.equal(await c.usdc.read.balanceOf([c.me]), 20n * USD);
    for (const t of [c.usdc, c.aaa, c.bbb]) for (const a of [vault, c.arrival.address, c.composer.address]) assert.equal(await t.read.balanceOf([a]), 0n);
    assert.equal(await c.usdc.read.allowance([vault, c.composer.address]), 0n);
  });

  it('spends all that arrived, to the last unit', async () => {
    const c = await setup();
    const order = { ...c.order, shares: [c.share(c.aaa, 3333n), c.share(c.bbb, 6667n)] };
    const vault = await c.arrive(order, PAID + 7n);
    await c.execute(order);
    assert.equal(await c.usdc.read.balanceOf([vault]), 0n);
    assert.equal(await c.usdc.read.balanceOf([c.me]), 0n);
  });

  it('gives every changed order another address', async () => {
    const c = await setup();
    const vault = await c.arrive();
    const thief = c.stranger.account.address;
    const lower = [{ ...c.order.shares[0], minOut: 1n }, ...c.order.shares.slice(1)];
    const changed = [
      { ...c.order, owner: thief }, { ...c.order, shares: lower }, { ...c.order, minAmountIn: 1n },
      { ...c.order, deadline: c.order.deadline + 1n }, { ...c.order, nonce: toHex(8, { size: 32 }) },
    ];
    for (const o of changed) {
      assert.notEqual(await c.arrival.read.addressOf([o]), vault);
      await error(c.execute(o), 'NotArrived');
    }
    assert.equal(await c.usdc.read.balanceOf([vault]), PAID);
  });

  it('waits for the full amount', async () => {
    const c = await setup();
    await c.arrive(c.order, c.order.minAmountIn - 1n);
    await error(c.execute(), 'NotArrived');
  });

  it('moves nothing when a minimum is missed, then refunds in full', async () => {
    const c = await setup();
    const order = { ...c.order, shares: [c.share(c.aaa, 5000n), c.share(c.bbb, 5000n, PAID)] };
    const vault = await c.arrive(order);
    await error(c.execute(order), 'InsufficientOutput');
    assert.equal(await c.usdc.read.balanceOf([vault]), PAID);

    const refund = () => c.arrival.write.refund([order, c.usdc.address], { account: c.stranger.account });
    await error(refund(), 'OnlyOwnerBeforeDeadline');
    await c.networkHelpers.time.increaseTo(order.deadline + 1n);
    await error(c.execute(order), 'Expired');
    await refund();
    assert.equal(await c.usdc.read.balanceOf([c.me]), PAID);
    await error(refund(), 'NothingToRefund');
  });

  it('lets the owner cancel early, and recovers money that arrives late or in another token', async () => {
    const c = await setup();
    const vault = await c.arrive();
    const cancel = (t: { address: Hex }) => c.arrival.write.refund([c.order, t.address], { account: c.owner.account });
    await cancel(c.usdc);
    assert.equal(await c.usdc.read.balanceOf([c.me]), PAID);
    await c.aaa.write.mint([vault, 5n]);
    await cancel(c.aaa);
    assert.equal(await c.aaa.read.balanceOf([c.me]), 5n);
  });

  it('refuses shares that are not whole, are native ETH, or swap nothing', async () => {
    const c = await setup();
    const eth = { ...c.share(c.aaa, 5000n), tokenOut: zeroAddress as Hex };
    for (const shares of [[c.share(c.aaa, 9999n)], [c.share(c.aaa, 5000n), eth], [c.share(c.usdc, 10_000n)], []]) {
      const order = { ...c.order, shares, nonce: keccak256(encodeAbiParameters([{ type: 'uint256' }], [BigInt(shares.length)])) };
      await c.arrive(order as typeof c.order);
      await error(c.execute(order as typeof c.order), 'BadShares');
    }
  });

  it('keeps everyone but BagArrival out of a vault', async () => {
    const c = await setup();
    const vault = await c.arrive();
    await c.execute();
    await c.usdc.write.mint([vault, PAID]);
    const direct = await c.viem.getContractAt('BagArrivalVault', vault);
    await error(direct.write.send([c.usdc.address, c.stranger.account.address], { account: c.stranger.account }), 'NotArrival');
    await error(direct.write.buy([c.composer.address, c.order], { account: c.stranger.account }), 'NotArrival');
    assert.equal(await c.usdc.read.balanceOf([vault]), PAID);
  });

  /** An order paid in ETH that buys AAA. */
  async function ethOrder() {
    const c = await setup();
    const weth = await c.viem.getContractAt('TestWETH', await c.arrival.read.weth());
    await c.addPool(weth);
    const spend = 10n ** 8n;
    const order = {
      ...c.order, tokenIn: weth.address, minAmountIn: spend,
      shares: [{ ...c.share(c.aaa, 6000n), minOut: (spend * 58n) / 100n }, { bps: 4000n, tokenOut: weth.address, minOut: 0n, hops: [] }],
    };
    return { ...c, weth, spend, order, vault: await c.arrival.read.addressOf([order]) };
  }

  it('takes native ETH as WETH, also after the vault exists', async () => {
    const c = await ethOrder();
    const pay = (value: bigint) => c.stranger.sendTransaction({ to: c.vault, value });
    await pay(c.spend - 1n);
    await error(c.execute(c.order), 'NotArrived');
    await pay(1n);
    await c.execute(c.order);
    assert.ok((await c.aaa.read.balanceOf([c.me])) >= c.order.shares[0].minOut);
    assert.equal(await c.weth.read.balanceOf([c.me]), (c.spend * 4n) / 10n);
    await pay(7n);
    await c.arrival.write.refund([c.order, c.weth.address], { account: c.owner.account });
    assert.equal(await c.weth.read.balanceOf([c.me]), (c.spend * 4n) / 10n + 7n);
    assert.equal(await c.pub.getBalance({ address: c.vault }), 0n);
  });

  describe('BagCourier', () => {
    async function courierSetup() {
      const c = await ethOrder();
      const endpoint = await c.viem.deployContract('LayerZeroEndpointMock', [], { value: 10n ** 18n });
      const courier = await c.viem.deployContract('BagCourier', [endpoint.address, c.composer.address]);
      const args = [40451, courier.address, c.vault, c.spend, '0x1234'] as const;
      const leg = { tokenIn: c.usdc.address, amountIn: 10n ** 12n, tokenOut: zeroAddress as Hex, minOut: 1n, hops: [{ venue: 0, nativeEth: false, tokenOut: c.weth.address, fee: 3000, tickSpacing: 0, hooks: zeroAddress as Hex }] };
      return { ...c, endpoint, courier, args, leg };
    }

    it('delivers ETH to the order and returns the rest', async () => {
      const c = await courierSetup();
      const cost = await c.courier.read.quote([...c.args]);
      assert.equal(cost, 10n ** 14n + (c.spend * 12n) / 10n);
      await c.viem.assertions.balancesHaveChanged(c.courier.write.sendNative([...c.args], { value: cost + 5n, account: c.stranger.account }), [
        { address: c.stranger.account.address, amount: -cost }, { address: c.vault, amount: c.spend }, { address: c.courier.address, amount: 0n },
      ]);
      const [sent] = await c.courier.getEvents.Sent();
      assert.equal(sent.args.order, '0x1234');
      await c.execute(c.order);
      assert.ok((await c.aaa.read.balanceOf([c.me])) >= c.order.shares[0].minOut);
    });

    it('sells a token for the ETH it needs and keeps nothing', async () => {
      const c = await courierSetup();
      const cost = await c.courier.read.quote([...c.args]);
      await c.usdc.write.mint([c.stranger.account.address, c.leg.amountIn]);
      await c.usdc.write.approve([c.courier.address, c.leg.amountIn], { account: c.stranger.account });
      // The test pool prices one unit of USDC at one wei, so ETH is added for the rest of the cost.
      await c.courier.write.sendToken([...c.args, c.leg, c.order.deadline], { value: cost - 10n ** 11n, account: c.stranger.account });
      assert.equal(await c.pub.getBalance({ address: c.vault }), c.spend);
      for (const t of [c.usdc, c.weth]) assert.equal(await t.read.balanceOf([c.courier.address]), 0n);
      assert.equal(await c.usdc.read.allowance([c.courier.address, c.composer.address]), 0n);
      assert.equal(await c.pub.getBalance({ address: c.courier.address }), 0n);
    });

    it('refuses too little money, an empty delivery and stray ETH', async () => {
      const c = await courierSetup();
      const cost = await c.courier.read.quote([...c.args]);
      const [eid, courier, vault, amount, order] = c.args;
      await error(c.courier.write.sendNative([...c.args], { value: cost - 1n }), 'NotEnough');
      await error(c.courier.write.sendNative([eid, courier, vault, 0n, order], { value: cost }), 'NothingToDeliver');
      await error(c.courier.write.sendNative([eid, courier, zeroAddress, amount, order], { value: cost }), 'NothingToDeliver');
      await error(c.courier.write.sendToken([...c.args, { ...c.leg, tokenOut: c.weth.address }, c.order.deadline]), 'BadLeg');
      await error(c.stranger.sendTransaction({ to: c.courier.address, value: 1n }), 'OnlyComposer');
    });
  });
});

describe('BagLanding', () => {
  const pad = (x: bigint | Hex, size: number) => toHex(BigInt(x), { size }).slice(2);
  const frame = (name: string, body: Hex = '0x') => `${toHex(name).slice(2).padEnd(48, '0')}${pad(1n, 4)}${pad(BigInt(body.length / 2 - 1), 4)}${body.slice(2)}`;

  async function land() {
    const c = await setup();
    const transmitter = await c.viem.deployContract('MessageTransmitterMock', [c.usdc.address]);
    const landing = await c.viem.deployContract('BagLanding', [transmitter.address, c.arrival.address]);
    const input = c.arrival.abi.find((f) => f.type === 'function' && f.name === 'execute') as { inputs: readonly [never] };
    /** 4 bytes of gas, then the order. */
    const encode = (order: unknown, gas = 3_000_000n) => `0x${pad(gas, 4)}${encodeAbiParameters(input.inputs, [order as never]).slice(2)}` as Hex;
    /** A CCTP V2 message. Only the fields that are read are filled in. */
    const message = (to: Hex, hooks: string, amount = PAID) =>
      `0x${'0'.repeat(216)}${pad(landing.address, 32)}${'0'.repeat(88)}${pad(to, 32)}${pad(amount, 32)}${'0'.repeat(256)}${hooks}` as Hex;
    const deliver = (m: Hex, gas?: bigint) => landing.write.execute([m, '0x01'], { account: c.stranger.account, gas });
    const vault = await c.arrival.read.addressOf([c.order]);
    return { ...c, landing, transmitter, message, deliver, vault, encode };
  }

  it('delivers the money and the basket in one transaction that anyone may send, once', async () => {
    const c = await land();
    const m = c.message(c.vault, frame('cctp-forward') + frame('bag-order', c.encode(c.order)));
    await error(c.transmitter.write.receiveMessage([m, '0x01']), 'Invalid caller');
    await c.deliver(m);
    assert.ok((await c.aaa.read.balanceOf([c.me])) >= c.order.shares[0].minOut);
    assert.equal(await c.usdc.read.balanceOf([c.me]), 20n * USD);
    for (const a of [c.vault, c.landing.address]) assert.equal(await c.usdc.read.balanceOf([a]), 0n);
    assert.deepEqual(await c.landing.getEvents.PurchaseFailed(), []);
    await error(c.deliver(m), 'Nonce already used');
  });

  it('still delivers when the purchase fails, and the owner gets a refund', async () => {
    const c = await land();
    const order = { ...c.order, shares: [c.share(c.aaa, 10_000n, PAID)] };
    const vault = await c.arrival.read.addressOf([order]);
    await c.deliver(c.message(vault, frame('cctp-forward') + frame('bag-order', c.encode(order))));
    assert.equal((await c.landing.getEvents.PurchaseFailed()).length, 1);
    assert.equal(await c.usdc.read.balanceOf([vault]), PAID);
    await c.arrival.write.refund([order, c.usdc.address], { account: c.owner.account });
    assert.equal(await c.usdc.read.balanceOf([c.me]), PAID);
  });

  it('delivers even without a readable order, since nobody else could', async () => {
    const c = await land();
    const broken = ['', frame('cctp-forward'), 'ff', frame('bag-order', '0x1234'), frame('bag-order', '0xffffffff12'), frame('bag-order', c.encode(c.order)).slice(0, -64)];
    for (const [i, hooks] of broken.entries()) await c.deliver(c.message(c.vault, hooks, PAID + BigInt(i)));
    assert.equal(await c.usdc.read.balanceOf([c.vault]), PAID * 6n + 15n);
  });

  it('keeps its gas bounded when an empty pool burns all it gets', async () => {
    const c = await land();
    // Everything but a sliver of the pool's money is gone, so the swap walks its whole price range.
    const hop = [{ venue: 0, nativeEth: false, tokenOut: c.empty.address, fee: 3000, tickSpacing: 0, hooks: zeroAddress as Hex }];
    const order = { ...c.order, shares: [{ bps: 10_000n, tokenOut: c.empty.address, minOut: 1n, hops: hop }] };
    const vault = await c.arrival.read.addressOf([order]);
    const hash = await c.deliver(c.message(vault, frame('bag-order', c.encode(order))), 15_000_000n);
    const { gasUsed } = await c.pub.getTransactionReceipt({ hash });
    assert.ok(gasUsed < 4_000_000n, `${gasUsed}`);
    assert.equal((await c.landing.getEvents.PurchaseFailed()).length, 1);
    assert.equal(await c.usdc.read.balanceOf([vault]), PAID);
  });

  it('refuses to run with gas for the delivery alone', async () => {
    const c = await land();
    const m = c.message(c.vault, frame('cctp-forward') + frame('bag-order', c.encode(c.order)));
    await error(c.deliver(m, 900_000n), 'MoreGasNeeded');
    assert.equal(await c.usdc.read.balanceOf([c.vault]), 0n);
  });
});
