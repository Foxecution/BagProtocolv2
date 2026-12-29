/**
 * Puts BagComposer on a test network and trades through it with the app's own engine: buy a basket with ETH,
 * rebalance it, sell it back into ETH. Test networks only: it refuses any other chain id. docs/BAG_COMPOSER.md.
 *
 *   npx hardhat compile
 *   npx tsx scripts/testnet-composer.ts <robinhood-testnet|base-sepolia|arbitrum-sepolia>          # on a local copy; sends nothing
 *   npx tsx scripts/testnet-composer.ts <...> --live                                               # on the test network itself
 *   npx tsx scripts/testnet-composer.ts <...> --live --composer 0x… --tokens 0x…,0x…,0x…           # trade again, deploy nothing
 *
 * --live reads BAG_TESTNET_PRIVATE_KEY (.env.local, never committed): a wallet that only ever holds test ETH.
 * It deploys three worthless test stocks with small Uniswap v3 pools against WETH, and needs about 0.012 test ETH.
 * BAG_TESTNET_RPC_URL replaces the public node.
 * BAG_TESTNET_POOL_ETH sets the ETH put into each pool (default 0.0001): more makes larger test buys possible.
 */
import './load-env';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, formatEther, getAddress, http, isAddress, parseAbi, parseEther, zeroAddress, type Abi, type Hex, type PublicClient, type WalletClient } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { composePurchase, composeRebalance, composeSweep, type ComposeDeps } from '../lib/bag-composer/compose';
import { constructorArgs, createRouteQuoter } from '../lib/bag-composer/quoter';
import { COMPOSER_TESTNETS, isComposerTestnet } from '../lib/bag-composer/testnets';

const STOCKS = [
  { symbol: 'tAAPL', perEth: 16 },
  { symbol: 'tNVDA', perEth: 25 },
  { symbol: 'tTSLA', perEth: 9 },
] as const;
const FEE = 3000;
const SPACING = 60;
/** Liquidity sits within about 22% of the start price, so a little ETH makes a usable pool. */
const HALF_RANGE = 33 * SPACING;
const POOL_WETH = parseEther(process.env.BAG_TESTNET_POOL_ETH || '0.0001');
const SPEND = parseEther('0.00003');
const ZERO = BigInt(0);

const WETH_ABI = parseAbi(['function deposit() payable', 'function transfer(address,uint256) returns (bool)']);
const FACTORY_ABI = parseAbi(['function createPool(address,address,uint24) returns (address)', 'function getPool(address,address,uint24) view returns (address)', 'function feeAmountTickSpacing(uint24) view returns (int24)']);
const POOL_ABI = parseAbi(['function initialize(uint160)']);
const MANAGER_ABI = parseAbi(['function protocolFeesAccrued(address) view returns (uint256)']);

const artifact = (path: string, name: string) => JSON.parse(readFileSync(`artifacts/contracts/${path}/${name}.json`, 'utf8')) as { abi: Abi; bytecode: Hex };

function sqrt(n: bigint): bigint {
  let x = n;
  for (let y = (x + BigInt(1)) / BigInt(2); y < x; y = (x + n / x) / BigInt(2)) x = y;
  return x;
}

async function main() {
  const [name = ''] = process.argv.slice(2);
  if (!isComposerTestnet(name)) throw new Error('usage: testnet-composer.ts <robinhood-testnet|base-sepolia|arbitrum-sepolia> [--live [--composer 0x… --tokens 0x…,0x…,0x…]]');
  const option = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] ?? '' : undefined);
  const live = process.argv.includes('--live');
  const { chainId, venues, explorer, rpcUrl } = COMPOSER_TESTNETS[name];
  const url = process.env.BAG_TESTNET_RPC_URL || rpcUrl;
  const node = createPublicClient({ transport: http(url, { retryCount: 6 }) }) as PublicClient;
  assert.equal(await node.getChainId(), chainId, 'the node is on another chain');

  let pub = node;
  let wallet: WalletClient;
  if (live) {
    const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
    if (!key) throw new Error('--live needs BAG_TESTNET_PRIVATE_KEY.');
    const chain = defineChain({ id: chainId, name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    pub = createPublicClient({ chain, transport: http(url, { retryCount: 6 }) }) as PublicClient;
    wallet = createWalletClient({ account: privateKeyToAccount(key, { nonceManager }), chain, transport: http(url, { retryCount: 6 }) });
  } else {
    const { viem } = await network.create({ network: 'testnetFork', override: { forking: { url } } } as never);
    pub = (await viem.getPublicClient()) as unknown as PublicClient;
    wallet = (await viem.getWalletClients())[0] as unknown as WalletClient;
  }
  const me = wallet.account!.address;
  const started = await pub.getBalance({ address: me });
  console.log(`${name} (${chainId}), ${live ? 'LIVE' : 'local copy'}, wallet ${me}, ${formatEther(started)} test ETH`);

  let gas = ZERO;
  const mined = async (label: string, sent: Promise<Hex>) => {
    const hash = await sent;
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    gas += receipt.gasUsed * receipt.effectiveGasPrice;
    console.log(`OK   ${label}: ${receipt.gasUsed} gas${live ? ` ${explorer}/tx/${hash}` : ''}`);
    // Public nodes sit behind a balancer: give the others time to see this block before reading from one of them.
    if (live) await new Promise((done) => setTimeout(done, 2_500));
    return receipt;
  };
  const write = (label: string, address: Hex, abi: Abi | readonly unknown[], functionName: string, args: unknown[], value?: bigint) =>
    mined(label, wallet.writeContract({ address, abi, functionName, args, value } as never));
  const deploy = async (label: string, a: { abi: Abi; bytecode: Hex }, args: readonly unknown[]) => {
    const address = getAddress((await mined(`deploy ${label}`, wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never))).contractAddress!);
    console.log(`     ${label} ${address}`);
    return address;
  };

  const factory = venues.factories[0].factory;
  assert.equal(await node.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'feeAmountTickSpacing', args: [FEE] }), SPACING);
  await node.readContract({ address: venues.poolManager, abi: MANAGER_ABI, functionName: 'protocolFeesAccrued', args: [venues.stable] });

  const given = option('--composer');
  if (given !== undefined && !isAddress(given)) throw new Error('--composer needs an address.');
  const composer = given ? getAddress(given) : await deploy('BagComposer', artifact('composer/BagComposer.sol', 'BagComposer'), constructorArgs(venues));

  const tokens: Hex[] = (option('--tokens')?.split(',') ?? []).map((t) => getAddress(t));
  if (tokens.length === 0) {
    const mock = artifact('mocks/ComposerTestHelpers.sol', 'TestLiquidity');
    const liquidity = await deploy('test liquidity', mock, [venues.poolManager]);
    const token = artifact('spike/MockToken.sol', 'MockToken');
    const funding = (POOL_WETH * BigInt(STOCKS.length) * BigInt(105)) / BigInt(100);
    await write('wrap ETH for the pools', venues.weth, WETH_ABI, 'deposit', [], funding);
    await write('fund the pools', venues.weth, WETH_ABI, 'transfer', [liquidity, funding]);
    for (const { symbol, perEth } of STOCKS) {
      const stock = await deploy(symbol, token, [`BAG test ${symbol.slice(1)}`, symbol, 18]);
      await write(`mint ${symbol}`, stock, token.abi, 'mint', [liquidity, parseEther('1000')]);
      await write(`open the ${symbol} pool`, factory, FACTORY_ABI, 'createPool', [stock, venues.weth, FEE]);
      const pool = await pub.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'getPool', args: [stock, venues.weth, FEE] });
      const stockFirst = BigInt(stock) < BigInt(venues.weth);
      const q192 = BigInt(2) ** BigInt(192);
      await write(`price ${symbol} at 1/${perEth} ETH`, pool, POOL_ABI, 'initialize', [sqrt(stockFirst ? q192 / BigInt(perEth) : q192 * BigInt(perEth))]);
      const tick = (stockFirst ? -1 : 1) * Math.round(Math.log(perEth) / Math.log(1.0001) / SPACING) * SPACING;
      const amount = BigInt(Math.floor((Number(POOL_WETH) * Math.sqrt(perEth)) / (1 - 1.0001 ** (-HALF_RANGE / 2))));
      await write(`fill the ${symbol} pool`, liquidity, mock.abi, 'addV3', [pool, tick - HALF_RANGE, tick + HALF_RANGE, amount]);
      tokens.push(stock);
    }
  }
  if (tokens.length !== 3) throw new Error('--tokens needs three addresses.');

  const deps: ComposeDeps = {
    client: pub,
    composer,
    // `chain` only picks the hook list and the price source; neither is used here.
    search: { chain: 'robinhood', venues, quote: createRouteQuoter(pub, venues), gasPrice: () => pub.getGasPrice() },
    now: () => Date.now() + (live ? 0 : 3_600_000),
    referenceImpactBps: async () => null,
  };
  const balance = (token: Hex, who: Hex = me) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const send = async (label: string, built: Awaited<ReturnType<typeof composePurchase>>) => {
    for (const a of built.approvals) await write('approve', getAddress(a.token), erc20Abi, 'approve', [a.spender, BigInt(a.amountRaw)]);
    const tx = built.transactionRequest;
    await mined(`${label} (worst swap ${((built.priceImpact?.impactBps ?? 0) / 100).toFixed(2)}%)`, wallet.sendTransaction({ to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value) } as never));
  };
  const common = { chain: 'robinhood', signerAddress: me, slippageBps: 100, apiKey: '' } as const;
  const leg = (i: number, weightBps: number) => ({ address: tokens[i], symbol: STOCKS[i].symbol, weightBps });

  const [dollarsHeld, ...held] = await Promise.all([venues.stable, ...tokens].map((t) => balance(t)));
  await send('BUY three stocks and the stablecoin with ETH', await composePurchase({ ...common, inputTokenAddress: zeroAddress, inputAmountRaw: SPEND.toString(), legs: [leg(0, 3000), leg(1, 3000), leg(2, 3000), { address: venues.stable, symbol: 'stable', weightBps: 1000 }] }, deps));
  const gained = async () => Promise.all(tokens.map(async (t, i) => (await balance(t)) - held[i]));
  // Every leg of this one crosses the same stablecoin pool: the later legs must be promised what the earlier ones leave.
  const [first, dollars] = [await gained(), (await balance(venues.stable)) - dollarsHeld];
  const together = await composePurchase({ ...common, inputTokenAddress: venues.stable, inputAmountRaw: (dollars / BigInt(2)).toString(), legs: [leg(0, 3400), leg(1, 3300), leg(2, 3300)] }, deps);
  await send('BUY three stocks with the stablecoin, all through one pool', together);
  const bought = await gained();
  tokens.forEach((t, i) => {
    const promised = (together.outputs[`swap_${i}.amountOut`] as { amount: { estimate: { value: bigint } } }).amount.estimate.value;
    const off = Number(bought[i] - first[i] - promised) / Number(promised);
    console.log(`     ${STOCKS[i].symbol}: received ${(off * 1e4).toFixed(3)} bps off the quote`);
  });
  assert(bought.every((x) => x > ZERO), 'a stock did not arrive');
  await send('REBALANCE half of the first stock into the other two', await composeRebalance({ ...common, sells: [{ address: tokens[0], symbol: STOCKS[0].symbol, amountRaw: (bought[0] / BigInt(2)).toString() }], buys: [leg(1, 5000), leg(2, 5000)], hubTokenAddress: venues.stable }, 'ONE_SELL', deps));
  const now = await gained();
  assert(now[0] < bought[0] && now[1] > bought[1] && now[2] > bought[2], 'the rebalance did not move the balances');
  await send('SELL the stocks into ETH', await composeSweep({ ...common, inputs: now.map((x, i) => ({ address: tokens[i], symbol: STOCKS[i].symbol, amountRaw: x.toString() })), outputTokenAddress: venues.weth, nativeOutput: true }, deps));

  assert.deepEqual(await gained(), [ZERO, ZERO, ZERO]);
  for (const t of [...tokens, venues.stable, venues.weth]) assert.equal(await balance(t, composer), ZERO);
  assert.equal(await pub.getBalance({ address: composer }), ZERO);
  console.log(`OK   nothing was left in the contract\nBagComposer ${composer}\ntokens ${tokens.join(',')}`);
  console.log(`spent ${formatEther(started - (await pub.getBalance({ address: me })))} test ETH in all, ${formatEther(gas)} of it gas`);
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 6).map((l) => l.slice(0, 200)).join('\n'));
  process.exit(1);
});
