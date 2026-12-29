/**
 * Puts BagArrival on a test network, or pays USDC on one test network and receives a basket on another.
 *
 *   npx hardhat compile
 *   npx tsx scripts/testnet-arrival.ts deploy <base-sepolia|arbitrum-sepolia> --composer 0x…
 *   npx tsx scripts/testnet-arrival.ts buy <from> <to> --arrival 0x… [--basket 0x…:5000,0x…:5000]
 *
 * EVM_KEY_FILE: JSON with `key`, a wallet that only ever holds test money. It needs a little ETH on both networks and
 * 0.1 test USDC on the first. To finish a purchase that was interrupted, add --burn 0x… (the hash of the payment).
 * Without --basket it buys half WETH and keeps half USDC. docs/BAG_ARRIVAL.md.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, parseAbi, toBytes, toHex, type Abi, type Hex, type PublicClient } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { BAG_ARRIVAL_ABI, decodeOrder, encodeOrder, planShares, type ArrivalOrder } from '../lib/bag-arrival/order';
import { createRouteQuoter } from '../lib/bag-composer/quoter';
import { COMPOSER_TESTNETS } from '../lib/bag-composer/testnets';
import { CHAINS, IRIS, decodeMessage, evmBurnCalls, evmMintCall, planBurn, readPayload } from '../packages/stellar-bridge/src/index';

const NETWORKS = { 'base-sepolia': CHAINS.testnet.base, 'arbitrum-sepolia': CHAINS.testnet.arbitrum } as const;
type Name = keyof typeof NETWORKS;
const PAY = BigInt(100_000); // 0.1 USDC
const MAX_FEE = PAY / BigInt(100);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const option = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const required = (flag: string) => getAddress(option(flag) ?? `missing ${flag}`);

function open(name: string) {
  if (!Object.hasOwn(NETWORKS, name)) throw new Error(`Unknown test network ${name}.`);
  const cctp = NETWORKS[name as Name];
  const net = COMPOSER_TESTNETS[name as Name];
  const chain = defineChain({ id: net.chainId, name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [net.rpcUrl] } } });
  const transport = http(net.rpcUrl, { retryCount: 6 });
  const pub = createPublicClient({ chain, transport }) as PublicClient;
  const account = privateKeyToAccount((JSON.parse(readFileSync(process.env.EVM_KEY_FILE ?? '', 'utf8')) as { key: Hex }).key, { nonceManager });
  const wallet = createWalletClient({ account, chain, transport });
  const mined = async (label: string, sent: Promise<Hex>) => {
    const hash = await sent;
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    console.log(`OK   ${name}: ${label}  ${net.explorer}/tx/${hash}`);
    await sleep(3_000); // public nodes lag behind each other
    return receipt;
  };
  return { cctp, net, pub, wallet, me: account.address, mined };
}

async function deploy(name: string) {
  const { net, pub, wallet, mined } = open(name);
  const composer = required('--composer');
  const weth = await pub.readContract({ address: composer, abi: parseAbi(['function weth() view returns (address)']), functionName: 'weth' });
  if (weth.toLowerCase() !== net.venues.weth.toLowerCase()) throw new Error('This is not a BagComposer of this network.');
  const { abi, bytecode } = JSON.parse(readFileSync('artifacts/contracts/arrival/BagArrival.sol/BagArrival.json', 'utf8')) as { abi: Abi; bytecode: Hex };
  const { contractAddress } = await mined('deploy BagArrival', wallet.deployContract({ abi, bytecode, args: [composer] } as never));
  console.log(`BagArrival ${contractAddress}`);
}

async function buy(fromName: string, toName: string) {
  const from = open(fromName);
  const to = open(toName);
  const arrival = required('--arrival');
  const { stable, weth } = to.net.venues;
  const addressOf = (order: ArrivalOrder) => to.pub.readContract({ address: arrival, abi: BAG_ARRIVAL_ABI, functionName: 'addressOf', args: [order] });

  let burnHash = option('--burn') as Hex | undefined;
  if (!burnHash) {
    const basket = (option('--basket') ?? `${weth}:5000,${stable}:5000`).split(',').map((part) => ({ address: getAddress(part.split(':')[0]), weightBps: Number(part.split(':')[1]) }));
    // `chain` only picks the list of allowed hooks, which test pools do not use.
    const search = { chain: 'base', venues: to.net.venues, quote: createRouteQuoter(to.pub, to.net.venues) } as const;
    const order: ArrivalOrder = {
      owner: to.me, tokenIn: getAddress(stable), minAmountIn: PAY - MAX_FEE, nonce: toHex(randomBytes(32)),
      shares: await planShares(search, getAddress(stable), PAY - MAX_FEE, basket, 300),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 7_200),
    };
    const burn = planBurn({ from: from.cctp, to: to.cctp, recipient: await addressOf(order), amount: PAY, maxFee: MAX_FEE, speed: 'fast', payload: toBytes(encodeOrder(order)) });
    const [approve, deposit] = evmBurnCalls(burn);
    await from.mined('approve', from.wallet.sendTransaction({ to: approve.to as Hex, data: approve.data as Hex }));
    burnHash = (await from.mined('pay 0.1 USDC', from.wallet.sendTransaction({ to: deposit.to as Hex, data: deposit.data as Hex }))).transactionHash;
  }

  console.log(`From here on only the payment's hash is used: ${burnHash}`);
  let signed: { status: string; message: string; attestation: string } | undefined;
  for (let i = 0; !signed && i < 40; i++) {
    if (i) await sleep(5_000);
    const res = await fetch(`${IRIS.testnet}/v2/messages/${from.cctp.domain}?transactionHash=${burnHash}`);
    if (res.ok) signed = ((await res.json()) as { messages: (typeof signed)[] }).messages.find((m) => m?.status === 'complete');
  }
  if (!signed) throw new Error(`Circle has not signed yet. Run again with --burn ${burnHash}`);
  const message = decodeMessage(signed.message);
  const order = decodeOrder(toHex(readPayload(message, to.cctp)));
  const vault = await addressOf(order);
  if (toHex(message.mintRecipient).slice(-40) !== vault.slice(2).toLowerCase()) throw new Error('The payment goes to another address than its order.');
  console.log(`Circle signed. Fee ${message.feeExecuted} of ${message.amount}`);

  const balances = () => Promise.all(order.shares.map((s) => to.pub.readContract({ address: s.tokenOut, abi: erc20Abi, functionName: 'balanceOf', args: [order.owner] })));
  const before = await balances();
  if ((await to.pub.readContract({ address: order.tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [vault] })) === BigInt(0)) {
    const mint = evmMintCall(planBurn({ from: from.cctp, to: to.cctp, recipient: vault, amount: message.amount, maxFee: message.maxFee }), signed.message, signed.attestation);
    await to.mined('deliver the USDC', to.wallet.sendTransaction({ to: mint.to as Hex, data: mint.data as Hex }));
  }
  await to.mined('buy the basket', to.wallet.writeContract({ address: arrival, abi: BAG_ARRIVAL_ABI, functionName: 'execute', args: [order] }));
  const after = await balances();
  order.shares.forEach((s, i) => {
    const got = after[i] - before[i];
    if (got <= BigInt(0) || got < s.minOut) throw new Error(`Too little of ${s.tokenOut} arrived.`);
    console.log(`     ${got} of ${s.tokenOut} (at least ${s.minOut})`);
  });
}

const [command, a = '', b = ''] = process.argv.slice(2);
const job = command === 'deploy' ? deploy(a) : command === 'buy' ? buy(a, b) : Promise.reject(new Error('usage: testnet-arrival.ts <deploy|buy> …'));
job.then(() => process.exit(0), (e: Error) => {
  console.error(e.message.split('\n').slice(0, 6).join('\n'));
  process.exit(1);
});
