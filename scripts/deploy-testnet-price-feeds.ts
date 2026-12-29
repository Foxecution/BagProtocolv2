/**
 * Price feeds for BAG's test stocks and WETH on a TEST network: one TestnetPoolPriceFeed each, reading the token's live
 * price from its own Uniswap v3 pools. Automatic rebalancing needs one per asset, and Chainlink does not know these tokens.
 *
 *   npx hardhat compile
 *   npx tsx scripts/deploy-testnet-price-feeds.ts base            # prints the pools and prices; sends nothing
 *   BAG_TESTNET_PRIVATE_KEY=0x… npx tsx scripts/deploy-testnet-price-feeds.ts base --deploy
 *
 * The addresses go to TESTNET_PRICE_FEEDS in lib/automation/deployments.ts.
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createWalletClient, erc20Abi, formatUnits, getAddress, parseAbi, zeroAddress, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BAG_CHAINS, isBagChain } from '@/lib/config/chains';
import { TEST_STOCKS } from '@/lib/config/test-tokens';
import { getChainPublicClient, getChainTransport } from '@/lib/blockchain/rpc/clients';
import { COMPOSER_VENUES } from '@/lib/bag-composer/config';

const [chain = ''] = process.argv.slice(2);
if (!isBagChain(chain)) throw new Error('usage: deploy-testnet-price-feeds.ts <chain> [--deploy]');
const FACTORY = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const { weth, stable, factories } = COMPOSER_VENUES[chain];

async function main(name: typeof chain & keyof typeof COMPOSER_VENUES) {
  const pub = getChainPublicClient(name);
  /** The pair's pool holding the most WETH: the one trades go through. */
  const pool = async (a: Hex, b: Hex): Promise<Hex> => {
    const found = await Promise.all(factories[0].tiers.map(async (fee) => {
      const address = await pub.readContract({ address: factories[0].factory, abi: FACTORY, functionName: 'getPool', args: [a, b, fee] });
      return { address, held: address === zeroAddress ? BigInt(0) : await pub.readContract({ address: weth, abi: erc20Abi, functionName: 'balanceOf', args: [address] }) };
    }));
    const best = found.reduce((x, y) => (y.held > x.held ? y : x));
    if (best.held === BigInt(0)) throw new Error(`no pool between ${a} and ${b}`);
    return best.address;
  };
  const wethPool = await pool(weth, stable);
  const feeds = [{ symbol: 'WETH', args: [weth, stable, wethPool, zeroAddress] as const }];
  for (const t of TEST_STOCKS.filter((s) => s.chain === name)) feeds.push({ symbol: t.symbol, args: [getAddress(t.address), stable, await pool(getAddress(t.address), weth), wethPool] as never });

  const artifact = JSON.parse(readFileSync('artifacts/contracts/testnet/TestnetPoolPriceFeed.sol/TestnetPoolPriceFeed.json', 'utf8')) as { abi: Abi; bytecode: Hex };
  for (const f of feeds) console.log(`${f.symbol}: ${f.args[2]}${f.args[3] === zeroAddress ? '' : ` then ${f.args[3]}`}`);
  if (!process.argv.includes('--deploy')) return console.log('Nothing was sent. Add --deploy to deploy.');
  const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error('BAG_TESTNET_PRIVATE_KEY is missing.');
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: BAG_CHAINS[name].viemChain as never, transport: getChainTransport(name) });
  const settle = () => new Promise((done) => setTimeout(done, 2_500));
  for (const f of feeds) {
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: f.args } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== 'success') throw new Error(`${f.symbol} was not deployed: ${hash}`);
    await settle();
    const round = (await pub.readContract({ address: receipt.contractAddress!, abi: artifact.abi, functionName: 'latestRoundData' })) as readonly bigint[];
    console.log(`'${f.args[0].toLowerCase()}': '${receipt.contractAddress!.toLowerCase()}', // ${f.symbol}, ${formatUnits(round[1], 8)} now`);
  }
}

main(chain).then(() => process.exit(0), (e) => {
  console.error((e as Error).message.replace(/https?:\/\/\S*(key|v2)\S*/gi, '<rpc>').split('\n').slice(0, 6).join('\n'));
  process.exit(1);
});
