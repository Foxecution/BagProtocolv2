import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { zeroAddress, type Hex } from 'viem';
import { V3_FACTORY, V3_POOL } from './helpers/composer-fixture.js';

const Q96 = 2n ** 96n;
const sqrt = (x: bigint) => {
  let r = x;
  for (let y = (x + 1n) / 2n; y < r; y = (y + x / y) / 2n) r = y;
  return r;
};

async function fixture(override?: { chainId: number }) {
  const { viem } = await network.connect(override && { override });
  const pc = await viem.getPublicClient();
  const [me] = await viem.getWalletClients();
  const token = (symbol: string, decimals: number) => viem.deployContract('MockToken', [symbol, symbol, decimals]);
  const [weth, usd, a, b] = [await token('WETH', 18), await token('USD', 6), await token('A', 18), await token('B', 8)];
  const factory = (await pc.waitForTransactionReceipt({ hash: await me.deployContract({ abi: V3_FACTORY.abi, bytecode: V3_FACTORY.bytecode } as never) })).contractAddress!;
  /** A pool where one whole `x` costs num/den whole `y`. */
  const pool = async (x: typeof weth, y: typeof weth, num: bigint, den: bigint): Promise<Hex> => {
    await me.writeContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'createPool', args: [x.address, y.address, 3000] } as never);
    const at = (await pc.readContract({ address: factory, abi: V3_FACTORY.abi, functionName: 'getPool', args: [x.address, y.address, 3000] } as never)) as Hex;
    const [dx, dy] = [10n ** BigInt(await x.read.decimals()), 10n ** BigInt(await y.read.decimals())];
    const xFirst = BigInt(x.address) < BigInt(y.address);
    const [top, bottom] = xFirst ? [num * dy, den * dx] : [den * dx, num * dy];
    if (num > 0n) await me.writeContract({ address: at, abi: V3_POOL.abi, functionName: 'initialize', args: [sqrt((top * Q96 * Q96) / bottom)] } as never);
    return at;
  };
  return { viem, pc, weth, usd, a, b, pool };
}

const near = (got: bigint, want: bigint) => assert.ok(got - want <= want / 100_000_000n + 1n && want - got <= want / 100_000_000n + 1n, `got ${got}, want ${want}`);

describe('TestnetPoolPriceFeed', () => {
  it('reads a token through one or two pools, whichever way round they are and whatever the decimals', async () => {
    const { viem, pc, weth, usd, a, b, pool } = await fixture();
    const wethUsd = await pool(weth, usd, 2_500n, 1n);
    const [aWeth, bWeth] = [await pool(a, weth, 1n, 10n), await pool(b, weth, 20n, 1n)];
    const read = async (token: Hex, first: Hex, second: Hex) => (await viem.deployContract('TestnetPoolPriceFeed', [token, usd.address, first, second])).read.latestRoundData();
    const [, price, , updatedAt] = await read(weth.address, wethUsd, zeroAddress);
    near(price, 2_500n * 10n ** 8n);
    assert.equal(updatedAt, (await pc.getBlock()).timestamp);
    near((await read(a.address, aWeth, wethUsd))[1], 250n * 10n ** 8n);
    near((await read(b.address, bWeth, wethUsd))[1], 50_000n * 10n ** 8n);
  });

  it('refuses pools that do not lead to the stablecoin, and one without a price', async () => {
    const { viem, weth, usd, a, pool } = await fixture();
    const aWeth = await pool(a, weth, 1n, 10n);
    const empty = await pool(weth, usd, 0n, 1n);
    await assert.rejects(viem.deployContract('TestnetPoolPriceFeed', [a.address, usd.address, aWeth, zeroAddress]), /PoolsDoNotConnect/);
    await assert.rejects(viem.deployContract('TestnetPoolPriceFeed', [usd.address, usd.address, aWeth, zeroAddress]), /PoolsDoNotConnect/);
    const feed = await viem.deployContract('TestnetPoolPriceFeed', [a.address, usd.address, aWeth, empty]);
    await assert.rejects(feed.read.latestRoundData(), /NoPrice/);
  });

  it('cannot be deployed on a main network', async () => {
    const { viem, weth, usd, pool } = await fixture({ chainId: 8453 });
    const p = await pool(weth, usd, 2_500n, 1n);
    await assert.rejects(viem.deployContract('TestnetPoolPriceFeed', [weth.address, usd.address, p, zeroAddress]), /TestnetOnly/);
  });
});
