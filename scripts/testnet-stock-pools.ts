/**
 * Gives BAG's test stocks a dollar pool each, so that a basket bought with test dollars does not have to go through the
 * test networks' ETH / dollar pools, which are shallow and quote anything from 1,500 to 14,000 dollars.
 *
 *   npx tsx scripts/testnet-stock-pools.ts <robinhood|base|arbitrum> <ETH to sell>          # prints the plan, sends nothing
 *   npx tsx scripts/testnet-stock-pools.ts <robinhood|base|arbitrum> <ETH to sell> --send
 *
 * The dollars come from selling that much test ETH through BagComposer. Test networks only.
 * Needs BAG_TESTNET_PRIVATE_KEY and compiled contracts (npx hardhat compile).
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createWalletClient, erc20Abi, formatEther, formatUnits, getAddress, http, parseAbi, parseEther, zeroAddress, type Abi, type Hex } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { composePurchase, routeSearch } from '../lib/bag-composer/compose';
import { COMPOSER_VENUES, ownComposerAddress } from '../lib/bag-composer/config';
import { COMPOSER_TESTNETS } from '../lib/bag-composer/testnets';
import { getChainPublicClient } from '../lib/blockchain/rpc/clients';
import { BAG_CHAINS, isBagChain } from '../lib/config/chains';
import { TEST_STOCKS } from '../lib/config/test-tokens';

const DOLLARS: Record<string, number> = { tAAPL: 230, tNVDA: 180, tTSLA: 400 };
const FEE = 3000;
const SPACING = 60;
/** Liquidity sits within about 22% of the start price. */
const HALF_RANGE = 33 * SPACING;

const FACTORY_ABI = parseAbi(['function createPool(address,address,uint24) returns (address)', 'function getPool(address,address,uint24) view returns (address)']);
const POOL_ABI = parseAbi(['function initialize(uint160)', 'function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)']);
const artifact = (path: string, name: string) => JSON.parse(readFileSync(`artifacts/contracts/${path}/${name}.json`, 'utf8')) as { abi: Abi; bytecode: Hex };

function sqrt(n: bigint): bigint {
  let x = n;
  for (let y = (x + BigInt(1)) / BigInt(2); y < x; y = (x + n / x) / BigInt(2)) x = y;
  return x;
}

async function main() {
  const [chain = '', eth = ''] = process.argv.slice(2);
  const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
  if (!isBagChain(chain) || !(Number(eth) > 0) || !key) throw new Error('usage: testnet-stock-pools.ts <robinhood|base|arbitrum> <ETH to sell> [--send], with BAG_TESTNET_PRIVATE_KEY');
  const { viemChain, chainId, sweepOutputToken: dollar } = BAG_CHAINS[chain];
  if (!Object.values(COMPOSER_TESTNETS).some((t) => t.chainId === chainId)) throw new Error('Test networks only.');
  const pub = getChainPublicClient(chain);
  const account = privateKeyToAccount(key, { nonceManager });
  const wallet = createWalletClient({ account, chain: viemChain, transport: http(Object.values(COMPOSER_TESTNETS).find((t) => t.chainId === chainId)!.rpcUrl, { retryCount: 6 }) });
  const balance = (token: Hex) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });

  const sale = await composePurchase(
    { chain, signerAddress: account.address, inputTokenAddress: zeroAddress, inputAmountRaw: parseEther(eth).toString(), legs: [{ address: dollar.address, symbol: dollar.symbol, weightBps: 10000 }], slippageBps: 300, maxPriceImpactBps: 9000 } as Parameters<typeof composePurchase>[0],
    { client: pub, composer: ownComposerAddress(chain)!, search: routeSearch(chain, pub), now: Date.now, referenceImpactBps: async () => null }
  );
  const expected = BigInt(sale.outputs['swap_0.amountOut'].amount!.estimate!.value as string | bigint);
  console.log(`${chain}: ${formatEther(await pub.getBalance({ address: account.address }))} ETH in the wallet; ${eth} ETH sells for ${formatUnits(expected, dollar.decimals)} ${dollar.symbol}`);
  if (!process.argv.includes('--send')) return console.log('Nothing sent. Add --send.');

  const mined = async (label: string, sent: Promise<Hex>) => {
    const hash = await sent;
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    console.log(`OK   ${label} ${hash}`);
    await new Promise((done) => setTimeout(done, 2_000)); // the public node's other replicas
    return receipt;
  };
  const write = (label: string, address: Hex, abi: Abi | readonly unknown[], functionName: string, args: unknown[]) => mined(label, wallet.writeContract({ address, abi, functionName, args } as never));

  const before = await balance(dollar.address as Hex);
  const tx = sale.transactionRequest;
  await mined('sell ETH', wallet.sendTransaction({ to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value) }));
  const got = (await balance(dollar.address as Hex)) - before;
  const stocks = TEST_STOCKS.filter((s) => s.chain === chain);
  const each = got / BigInt(stocks.length);

  const mock = artifact('mocks/ComposerTestHelpers.sol', 'TestLiquidity');
  const token = artifact('spike/MockToken.sol', 'MockToken');
  const { factories, poolManager } = COMPOSER_VENUES[chain];
  const factory = factories[0].factory;
  const provider = getAddress((await mined('deploy the liquidity holder', wallet.deployContract({ abi: mock.abi, bytecode: mock.bytecode, args: [poolManager] } as never))).contractAddress!);
  await write(`fund it with ${formatUnits(got, dollar.decimals)} ${dollar.symbol}`, dollar.address as Hex, erc20Abi, 'transfer', [provider, each * BigInt(stocks.length)]);

  for (const { symbol, address } of stocks) {
    const usd = DOLLARS[symbol];
    await write(`mint ${symbol}`, address, token.abi, 'mint', [provider, parseEther('1000')]);
    const stockFirst = BigInt(address) < BigInt(dollar.address);
    const read = () => pub.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'getPool', args: [address, dollar.address as Hex, FEE] });
    if ((await read()) !== zeroAddress) throw new Error(`${symbol} already has a ${dollar.symbol} pool.`);
    await write(`open the ${symbol} pool`, factory, FACTORY_ABI, 'createPool', [address, dollar.address, FEE]);
    const pool = await read();
    const q192 = BigInt(2) ** BigInt(192);
    const [stockUnit, dollarUnits] = [BigInt(10) ** BigInt(18), BigInt(usd) * BigInt(10) ** BigInt(dollar.decimals)];
    await write(`price ${symbol} at ${usd} dollars`, pool, POOL_ABI, 'initialize', [sqrt(stockFirst ? (q192 * dollarUnits) / stockUnit : (q192 * stockUnit) / dollarUnits)]);
    const raw = usd * 10 ** (dollar.decimals - 18);
    const tick = Math.round(((stockFirst ? 1 : -1) * Math.log(raw)) / Math.log(1.0001) / SPACING) * SPACING;
    // 4% spare: the middle of the range is the nearest usable tick, not exactly the price.
    const liquidity = BigInt(Math.floor((Number(each) * 0.96) / (Math.sqrt(raw) * (1 - 1.0001 ** (-HALF_RANGE / 2)))));
    await write(`fill the ${symbol} pool ${pool}`, provider, mock.abi, 'addV3', [pool, tick - HALF_RANGE, tick + HALF_RANGE, liquidity]);
  }
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 6).map((l) => l.slice(0, 200)).join('\n'));
  process.exit(1);
});
