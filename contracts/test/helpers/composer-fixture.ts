import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { network } from 'hardhat';
import { erc20Abi, getAddress, parseEther, zeroAddress, type Hex, type PublicClient } from 'viem';
import type { Hop } from '../../../lib/bag-composer/abi';
import type { composePurchase, ComposeDeps } from '../../../lib/bag-composer/compose';
import type { ComposerVenues } from '../../../lib/bag-composer/config';
import { constructorArgs, createRouteQuoter } from '../../../lib/bag-composer/quoter';

// BagComposer on a local chain with the REAL Uniswap v3 and v4 bytecode, shared by its own tests and the automation adapter's.

const require = createRequire(import.meta.url);
export const V3_FACTORY = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json') as { abi: never[]; bytecode: Hex };
export const V3_POOL = require('@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json') as { abi: never[]; bytecode: Hex };
const V4_MANAGER = JSON.parse(readFileSync('node_modules/@uniswap/v4-core/out/PoolManager.sol/PoolManager.json', 'utf8')) as { abi: never[]; bytecode: { object: Hex } };

export const E18 = 10n ** 18n;
export const FAR = 10n ** 12n;
const SPACING: Record<number, number> = { 500: 10, 3000: 60, 10000: 200 };
const sqrt = (n: bigint) => {
  let x = n;
  for (let y = (x + 1n) / 2n; y < x; y = (x + n / x) / 2n) x = y;
  return x;
};

export async function setup() {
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
    search: { chain: 'robinhood', venues, quote: createRouteQuoter(pub, venues), gasPrice: () => pub.getGasPrice() },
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
