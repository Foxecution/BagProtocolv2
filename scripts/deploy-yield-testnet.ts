/**
 * Deploys BagYieldTopUp and a TestnetYieldVault to a TEST network, and prints the settings.
 *
 *   npx hardhat compile
 *   npx tsx scripts/deploy-yield-testnet.ts <base-sepolia|arbitrum-sepolia|robinhood-testnet> <test stablecoin 0x…> [--deploy] [--fund <amount> <days>]
 *
 * Without --deploy it only checks the network and the token. Environment: DEPLOYER_PRIVATE_KEY (a test key;
 * never printed) and, optionally, TESTNET_RPC_URL. Refuses any network whose chain id is not the test network's.
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, formatEther, getAddress, http, isAddress, keccak256, parseAbi, parseUnits, type Abi, type Chain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrumSepolia, baseSepolia } from 'viem/chains';

const robinhoodTestnet = defineChain({
  id: 46630, name: 'Robinhood Chain Testnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.testnet.chain.robinhood.com'] } }, testnet: true,
});
const CHAINS: Record<string, Chain> = { 'base-sepolia': baseSepolia as Chain, 'arbitrum-sepolia': arbitrumSepolia, 'robinhood-testnet': robinhoodTestnet };

const artifact = (file: string, name: string) => JSON.parse(readFileSync(`artifacts/contracts/${file}/${name}.json`, 'utf8')) as { abi: Abi; bytecode: Hex };

async function main() {
  const [chainArg, tokenArg, ...rest] = process.argv.slice(2);
  const chain = CHAINS[chainArg ?? ''];
  if (!chain || !tokenArg || !isAddress(tokenArg, { strict: false })) throw new Error(`usage: deploy-yield-testnet.ts <${Object.keys(CHAINS).join('|')}> <token 0x…> [--deploy] [--fund <amount> <days>]`);
  const token = getAddress(tokenArg);
  const transport = http(process.env.TESTNET_RPC_URL?.trim() || undefined);
  const pub = createPublicClient({ chain, transport });
  const id = await pub.getChainId();
  if (id !== chain.id) throw new Error(`the RPC reports chain ${id}, expected ${chain.id}`);
  const read = { address: token, abi: erc20Abi } as const;
  const [symbol, decimals] = await Promise.all([pub.readContract({ ...read, functionName: 'symbol' }), pub.readContract({ ...read, functionName: 'decimals' })]);
  console.log(`${chain.name}: ${symbol} ${token}, ${decimals} decimals`);
  if (decimals !== 6) throw new Error('BAG expects a 6-decimal stablecoin');

  const fundAt = rest.indexOf('--fund');
  const [amount, days] = fundAt === -1 ? [null, 0] : [parseUnits(rest[fundAt + 1] ?? '', decimals), Number(rest[fundAt + 2])];
  if (amount !== null && (amount <= 0n || !(days > 0 && days <= 365))) throw new Error('--fund needs an amount and a number of days from 1 to 365');
  if (!rest.includes('--deploy')) return console.log('Checks passed. Nothing sent; add --deploy to deploy.');

  const key = process.env.DEPLOYER_PRIVATE_KEY?.trim() ?? '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEPLOYER_PRIVATE_KEY is not a 0x-prefixed private key (value not shown)');
  const account = privateKeyToAccount(key as Hex);
  const wallet = createWalletClient({ account, chain, transport });
  const before = await pub.getBalance({ address: account.address });
  console.log(`From ${account.address}, ${formatEther(before)} test ETH`);

  const mined = async (hash: Hex, what: string) => {
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${what} failed: ${hash}`);
    console.log(`${what}: ${r.contractAddress ? `${getAddress(r.contractAddress)}, block ${r.blockNumber}, ` : ''}tx ${hash}`);
    return r;
  };
  const deploy = async (file: string, name: string, args: unknown[]) => {
    const a = artifact(file, name);
    return mined(await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args }), name);
  };
  const topUp = await deploy('yield/BagYieldTopUp.sol', 'BagYieldTopUp', []);
  const vault = await deploy('testnet/TestnetYieldVault.sol', 'TestnetYieldVault', [token]);
  if (amount !== null) {
    await mined(await wallet.writeContract({ ...read, functionName: 'approve', args: [vault.contractAddress!, amount] }), 'approve');
    await mined(await wallet.writeContract({ address: vault.contractAddress!, abi: parseAbi(['function fund(uint256 amount, uint256 duration)']), functionName: 'fund', args: [amount, BigInt(Math.round(days * 86_400))] }), 'fund');
  }
  // The deployment block's state may lag behind the receipt on a load-balanced RPC.
  let code: Hex | undefined;
  for (let i = 0; i < 10 && !code; i++) {
    code = await pub.getCode({ address: topUp.contractAddress! });
    if (!code) await new Promise((r) => setTimeout(r, 2000));
  }
  if (!code) throw new Error('the deployed code could not be read; compute its hash later');
  console.log(`\nYIELD_TOP_UP_ADDRESS_<CHAIN>=${getAddress(topUp.contractAddress!)}\nYIELD_TOP_UP_CODE_HASH_<CHAIN>=${keccak256(code)}`);
  console.log(`lib/config/yield-vaults.ts: address ${getAddress(vault.contractAddress!)}, shareDecimals 18, fromBlock ${vault.blockNumber}`);
}

main().catch((e) => {
  console.error(((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).replace(/https?:\/\/\S+/g, '<url>'));
  process.exit(1);
});
