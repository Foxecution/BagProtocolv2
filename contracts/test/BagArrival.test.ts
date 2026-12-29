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
  for (const t of [aaa, bbb]) {
    const pair = [usdc.address, t.address, 3000];
    await deployer.writeContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'createPool', args: pair } as never);
    const pool = (await pub.readContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'getPool', args: pair } as never)) as Hex;
    await deployer.writeContract({ address: pool, abi: V3_POOL.abi, functionName: 'initialize', args: [Q96] } as never); // 1:1
    await lp.write.addV3([pool, -887220, 887220, 10n ** 13n]);
  }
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
  return { viem, networkHelpers, pub, owner, stranger, usdc, aaa, bbb, composer, arrival, share, order, arrive, execute, me };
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
});
