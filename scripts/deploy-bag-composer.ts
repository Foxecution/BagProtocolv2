/**
 * Deploys contracts/composer/BagComposer.sol to Robinhood Chain or Base. Guide: docs/BAG_COMPOSER.md.
 *
 *   npx hardhat compile
 *   npx tsx scripts/deploy-bag-composer.ts <robinhood|base>                   # check the venues, print the cost; sends nothing
 *   npx tsx scripts/deploy-bag-composer.ts <robinhood|base> --quote 0x… 100   # and quote 100 units of the stablecoin into a token
 *   npx tsx scripts/deploy-bag-composer.ts <robinhood|base> --deploy          # deploy + verify
 *   npx tsx scripts/deploy-bag-composer.ts <robinhood|base> --verify 0x…      # verify an existing deployment
 *
 * --deploy refuses unless BOTH are set (on your own machine, in .env.local, never committed):
 *   BAG_COMPOSER_DEPLOYER_PRIVATE_KEY   one-off key with a little ETH for gas; never printed or written
 *   BAG_COMPOSER_DEPLOY_CONFIRM         must equal I_UNDERSTAND_THIS_DEPLOYS_TO_<CHAIN>
 * The contract has no owner, so the deployer keeps no power over it.
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, encodeDeployData, erc20Abi, formatEther, formatUnits, getAddress, http, isAddress, parseAbi, parseUnits, type Abi, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { COMPOSER_VENUES, isOwnComposerChain, type OwnComposerChain } from '../lib/bag-composer/config';
import { constructorArgs } from '../lib/bag-composer/quoter';
import { quoteOwnSwap, routeSearch } from '../lib/bag-composer/compose';
import { BAG_CHAINS } from '../lib/config/chains';
import { scriptRpcUrl } from './rpc-url';

function refuse(message: string): never {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}

const chainArg = process.argv[2] ?? '';
if (!isOwnComposerChain(chainArg)) refuse('name the chain: robinhood or base.');
const chainKey: OwnComposerChain = chainArg;
const venues = COMPOSER_VENUES[chainKey];
const rpcUrl = scriptRpcUrl(chainKey);
const chain = defineChain({ id: BAG_CHAINS[chainKey].chainId, name: chainKey, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
const artifact = JSON.parse(readFileSync('artifacts/contracts/composer/BagComposer.sol/BagComposer.json', 'utf8')) as { abi: Abi; bytecode: Hex; deployedBytecode: Hex; immutableReferences: Record<string, { start: number; length: number }[]> };

const VIEWS = parseAbi([
  'function feeAmountTickSpacing(uint24) view returns (int24)',
  'function tickSpacingToFee(int24) view returns (uint24)',
  'function protocolFeesAccrued(address) view returns (uint256)',
  'function symbol() view returns (string)',
]);

/** Each venue must answer the way its kind of contract does; an address with other code is refused. */
async function checkVenues(): Promise<void> {
  const chainId = await pub.getChainId();
  if (chainId !== chain.id) refuse(`the node reports chain ${chainId}, expected ${chain.id}.`);
  const read = (address: Hex, functionName: 'feeAmountTickSpacing' | 'tickSpacingToFee' | 'protocolFeesAccrued' | 'symbol', args: unknown[]) =>
    pub.readContract({ address, abi: VIEWS, functionName, args } as never).catch(() => refuse(`${address} does not answer ${functionName}: wrong address for ${chainKey}?`));
  for (const f of venues.factories) {
    const known = await Promise.all(f.tiers.map((t) => read(f.factory, f.byTickSpacing ? 'tickSpacingToFee' : 'feeAmountTickSpacing', [t])));
    if (!known.some((v) => Number(v) > 0)) refuse(`${f.name} ${f.factory} knows none of its tiers.`);
    console.log(`OK   ${f.name} ${f.factory}`);
  }
  await read(venues.poolManager, 'protocolFeesAccrued', [venues.stable]);
  console.log(`OK   uniswap-v4 PoolManager ${venues.poolManager}`);
  console.log(`OK   tokens ${await read(venues.weth, 'symbol', [])} ${venues.weth} · ${await read(venues.stable, 'symbol', [])} ${venues.stable}`);
}

/** Deployed code must equal the compiled code everywhere except the constructor's immutables. */
async function verify(address: Hex): Promise<boolean> {
  const code = (await pub.getCode({ address })) ?? '0x';
  const blank = (hex: string) => {
    const bytes = Buffer.from(hex.slice(2), 'hex');
    for (const ref of Object.values(artifact.immutableReferences).flat()) bytes.fill(0, ref.start, ref.start + ref.length);
    return bytes.toString('hex');
  };
  const sameCode = blank(code) === blank(artifact.deployedBytecode);
  const abi = parseAbi(['function weth() view returns (address)', 'function poolManager() view returns (address)', 'struct Factory { address factory; bool byTickSpacing; }', 'function factories() view returns (Factory[])']);
  const [weth, manager, listed] = await Promise.all([
    pub.readContract({ address, abi, functionName: 'weth' }),
    pub.readContract({ address, abi, functionName: 'poolManager' }),
    pub.readContract({ address, abi, functionName: 'factories' }),
  ]);
  const checks = {
    'code matches this build': sameCode,
    WETH: weth === venues.weth,
    PoolManager: manager === venues.poolManager,
    'pool factories, in order': listed.length === venues.factories.length && listed.every((f, i) => f.factory === getAddress(venues.factories[i].factory) && f.byTickSpacing === venues.factories[i].byTickSpacing),
  };
  for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
  return Object.values(checks).every(Boolean);
}

async function main() {
  await checkVenues();
  const flag = (name: string) => process.argv.indexOf(name);

  if (flag('--verify') !== -1) {
    const target = process.argv[flag('--verify') + 1];
    if (!target || !isAddress(target, { strict: false })) refuse('--verify needs the BagComposer address.');
    const ok = await verify(getAddress(target));
    console.log(ok ? 'VERIFIED' : 'NOT VERIFIED');
    process.exit(ok ? 0 : 1);
  }

  if (flag('--quote') !== -1) {
    const [token, amount] = [process.argv[flag('--quote') + 1], process.argv[flag('--quote') + 2] ?? '100'];
    if (!token || !isAddress(token, { strict: false })) refuse('--quote needs a token address.');
    const decimals = await pub.readContract({ address: venues.stable, abi: erc20Abi, functionName: 'decimals' });
    const deps = { client: pub, search: routeSearch(chainKey, pub), composer: venues.weth, now: Date.now, referenceImpactBps: async () => null };
    const q = await quoteOwnSwap(chainKey, venues.stable, token, parseUnits(amount, decimals).toString(), deps);
    console.log(q ? `QUOTE ${amount} -> ${formatUnits(q.amountOut, q.outputDecimals)} via ${q.route}, cost ${(q.costBps / 100).toFixed(2)}%` : 'QUOTE no pool can take this trade');
  }

  const args = constructorArgs(venues);
  const [gas, gasPrice] = await Promise.all([pub.estimateGas({ data: encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args }) } as never), pub.getGasPrice()]);
  console.log(`COST about ${formatEther(gas * gasPrice)} ETH (${gas} gas at ${gasPrice} wei; Base adds a small L1 data fee)`);

  if (flag('--deploy') === -1) return console.log('Nothing was sent. Add --deploy to deploy.');
  const phrase = `I_UNDERSTAND_THIS_DEPLOYS_TO_${chainKey.toUpperCase()}`;
  const key = process.env.BAG_COMPOSER_DEPLOYER_PRIVATE_KEY as Hex | undefined;
  if (!key) refuse('set BAG_COMPOSER_DEPLOYER_PRIVATE_KEY (a one-off deploy key).');
  if (process.env.BAG_COMPOSER_DEPLOY_CONFIRM !== phrase) refuse(`set BAG_COMPOSER_DEPLOY_CONFIRM=${phrase}.`);
  const account = privateKeyToAccount(key);
  const hash = await createWalletClient({ account, chain, transport: http(rpcUrl) }).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as never });
  console.log(`deploy tx: ${hash}`);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success' || !receipt.contractAddress) refuse(`the deployment failed: ${hash}`);
  console.log(`BagComposer: ${receipt.contractAddress} (block ${receipt.blockNumber})`);
  if (!(await verify(receipt.contractAddress))) refuse('the deployed contract does not match. Do not configure this address.');
  console.log(`VERIFIED. When ready for a small live test, set BAG_COMPOSER_ADDRESS_${chainKey.toUpperCase()}=${receipt.contractAddress} and remove the deploy key.`);
}

main().catch((e) => {
  console.error((e as Error).message.split(rpcUrl).join('<rpc>').split('\n')[0]);
  process.exit(2);
});
