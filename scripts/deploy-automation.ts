/**
 * Deploys automatic buying and rebalancing to a TEST network: BagComposerDcaAdapter, BagDcaExecutor and
 * BagRebalanceExecutor (docs/AUTOMATION.md). Main networks are refused: the contracts have had no outside audit.
 *
 *   npx hardhat compile
 *   npx tsx scripts/deploy-automation.ts --chain base --rpc https://sepolia.base.org \
 *     --factory 0xBagFactory --composer 0xBagComposer [--registry 0xStrategyRegistry] [--via 0xWETH,0xUSDC] \
 *     [--test-feed 0xToken=123.45 ...]                       # prints the plan and the gas; sends nothing
 *   ... --deploy                                             # deploys, checks, prints the environment lines
 *
 * --chain is the network's name in the app (lib/config/chains.ts): it becomes part of the contracts.
 * --via lists the tokens a route may pass through on its way.
 * --test-feed also deploys a hand-set price feed for a token Chainlink does not serve on that network.
 * --deploy needs AUTOMATION_DEPLOYER_PRIVATE_KEY (a test key; never printed). The contracts have no owner.
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, encodeDeployData, formatEther, getAddress, http, isAddress, keccak256, parseAbi, parseUnits, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/** The networks this script may deploy to: Base Sepolia, Arbitrum Sepolia, Sepolia, Robinhood Chain Testnet, a local node. */
const TEST_NETWORKS = new Set([84_532, 421_614, 11_155_111, 46_630, 31_337]);
const ZERO: Hex = `0x${'0'.repeat(40)}`;

function refuse(message: string): never {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}
const values = (flag: string) => process.argv.flatMap((a, i) => (a === flag ? [process.argv[i + 1] ?? ''] : []));
const address = (v: string, what: string): Hex => (isAddress(v, { strict: false }) ? getAddress(v) : refuse(`${what} needs an address.`));

const label = values('--chain')[0] ?? refuse('--chain is missing.');
const rpcUrl = values('--rpc')[0] ?? process.env[`${label.toUpperCase()}_RPC_URL`] ?? refuse('--rpc is missing.');
const factory = address(values('--factory')[0] ?? '', '--factory');
const composer = address(values('--composer')[0] ?? '', '--composer');
const registry = values('--registry')[0] ? address(values('--registry')[0], '--registry') : ZERO;
const via = (values('--via')[0] ?? '').split(',').filter(Boolean).map((v) => address(v, '--via'));
const testFeeds = values('--test-feed').map((v) => {
  const [token, usd] = v.split('=');
  if (!/^\d+(\.\d{1,8})?$/.test(usd ?? '') || Number(usd) <= 0) refuse('--test-feed needs 0xToken=price.');
  return { token: address(token, '--test-feed'), answer: parseUnits(usd, 8) };
});

const artifact = (path: string) => JSON.parse(readFileSync(`artifacts/contracts/${path}`, 'utf8')) as { abi: Abi; bytecode: Hex };

async function main() {
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const id = await probe.getChainId();
  if (!TEST_NETWORKS.has(id)) refuse(`chain ${id} is not one of the known test networks.`);
  const chain = defineChain({ id, name: label, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  for (const [name, a] of [['BagFactory', factory], ['BagComposer', composer], ...(registry === ZERO ? [] : [['StrategyRegistry', registry]]), ...via.map((v) => ['--via token', v])] as [string, Hex][]) {
    if (!(await pub.getCode({ address: a }))) refuse(`${name} ${a} has no code on chain ${id}.`);
  }

  const adapter = artifact('dca/BagComposerDcaAdapter.sol/BagComposerDcaAdapter.json');
  const dca = artifact('dca/BagDcaExecutor.sol/BagDcaExecutor.json');
  const rebalance = artifact('rebalance/BagRebalanceExecutor.sol/BagRebalanceExecutor.json');
  const feed = artifact('mocks/TestnetPriceFeed.sol/TestnetPriceFeed.json');
  const key = process.env.AUTOMATION_DEPLOYER_PRIVATE_KEY as Hex | undefined;
  const gasPrice = await pub.getGasPrice();

  if (!process.argv.includes('--deploy')) {
    // The executors read their adapter while being built, so only the adapter and feeds can be estimated before it
    // exists. Code storage dominates: 200 gas per byte plus creation overhead.
    const estimate = (await pub.estimateGas({ data: encodeDeployData({ abi: adapter.abi, bytecode: adapter.bytecode, args: [composer, via] }) } as never)) + [dca, rebalance, ...testFeeds.map(() => feed)].reduce((sum, a) => sum + BigInt(a.bytecode.length / 2) * BigInt(230) + BigInt(150_000), BigInt(0));
    console.log(`Chain ${id} as "${label}": adapter, DCA executor, rebalance executor and ${testFeeds.length} test feed(s).`);
    console.log(`COST about ${formatEther(estimate * gasPrice)} test ETH (${estimate} gas). Nothing was sent. Add --deploy to deploy.`);
    return;
  }
  if (!key) refuse('set AUTOMATION_DEPLOYER_PRIVATE_KEY (a test key).');
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const deploy = async (name: string, a: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<Hex> => {
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args: args as never });
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success' || !receipt.contractAddress) refuse(`${name} was not deployed: ${hash}`);
    console.log(`${name} ${getAddress(receipt.contractAddress)} (${receipt.gasUsed} gas, ${hash})`);
    return getAddress(receipt.contractAddress);
  };

  const at = await deploy('BagComposerDcaAdapter', adapter, [composer, via]);
  const executors = { DCA: await deploy('BagDcaExecutor', dca, [factory, registry, at, label]), REBALANCE: await deploy('BagRebalanceExecutor', rebalance, [factory, registry, at, label]) };
  const feeds: Record<string, Hex> = {};
  for (const f of testFeeds) feeds[f.token.toLowerCase()] = await deploy(`TestnetPriceFeed for ${f.token}`, feed, [f.answer]);

  const views = parseAbi(['function adapter() view returns (address)', 'function swapRouter() view returns (address)', 'function bagFactory() view returns (address)', 'function chainLabel() view returns (string)']);
  console.log('\nFor the app’s environment:');
  for (const [kind, executor] of Object.entries(executors)) {
    const read = (functionName: 'adapter' | 'swapRouter' | 'bagFactory' | 'chainLabel') => pub.readContract({ address: executor, abi: views, functionName });
    if ((await read('adapter')) !== at || (await read('swapRouter')) !== composer || (await read('bagFactory')) !== factory || (await read('chainLabel')) !== label) refuse(`${executor} does not answer as deployed. Do not use it.`);
    console.log(`${kind}_EXECUTOR_ADDRESS_${label.toUpperCase()}=${executor}`);
    console.log(`${kind}_EXECUTOR_CODE_HASH_${label.toUpperCase()}=${keccak256((await pub.getCode({ address: executor }))!)}`);
  }
  if (testFeeds.length) console.log(`${label === 'robinhood' ? 'ROBINHOOD_CHAINLINK_FEEDS' : `CHAINLINK_FEEDS_${label.toUpperCase()}`}='${JSON.stringify(feeds)}'`);
}

main().catch((e) => {
  console.error((e as Error).message.split(rpcUrl).join('<rpc>').split('\n')[0]);
  process.exit(2);
});
