/**
 * An account with only a post-quantum key buys a basket through BagComposer on a test network, with the real
 * ERC-4337 EntryPoint. Another key and a reused signature are refused. Test networks only.
 *
 *   npx hardhat compile
 *   npx tsx scripts/quantum/buy-on-testnet.ts <base-sepolia|...> --composer 0x… --tokens 0x…,0x…          # on a local copy; sends nothing
 *   npx tsx scripts/quantum/buy-on-testnet.ts <base-sepolia|...> --composer 0x… --tokens 0x…,0x… --live   # on the test network itself
 *
 * scripts/testnet-composer.ts deploys the composer and the test tokens and prints both. --live reads
 * BAG_TESTNET_PRIVATE_KEY: an ordinary wallet that pays the network fees and gives the account 0.00003 test ETH to
 * spend. --verifier 0x… reuses a verifier deployed before.
 */
import '../load-env';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { bytesToHex, concat, createPublicClient, createWalletClient, defineChain, encodeFunctionData, erc20Abi, formatEther, getAddress, hexToBytes, http, pad, parseEther, stringToHex, toHex, zeroAddress, type Abi, type Hex, type PublicClient, type WalletClient } from 'viem';
import { entryPoint07Abi, entryPoint07Address } from 'viem/account-abstraction';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { composePurchase, type ComposeDeps } from '../../lib/bag-composer/compose';
import { createRouteQuoter } from '../../lib/bag-composer/quoter';
import { COMPOSER_TESTNETS, isComposerTestnet } from '../../lib/bag-composer/testnets';
import { leanSphincsKey, type LeanSphincsKey } from '../../stellar/app/src/lean-sphincs';

const SPEND = parseEther('0.00003');
const ZERO = BigInt(0);
const artifact = JSON.parse(readFileSync('artifacts/contracts/quantum/QuantumAccount.sol/QuantumAccount.json', 'utf8')) as { abi: Abi; bytecode: Hex };

async function main() {
  const [name = ''] = process.argv.slice(2);
  const option = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] ?? '' : undefined);
  const live = process.argv.includes('--live');
  if (!isComposerTestnet(name) || !option('--composer') || !option('--tokens')) throw new Error('usage: buy-on-testnet.ts <network> --composer 0x… --tokens 0x…,0x… [--verifier 0x…] [--live]');
  const composer = getAddress(option('--composer')!);
  const tokens = option('--tokens')!.split(',').map((t) => getAddress(t));
  const { chainId, venues, explorer, rpcUrl } = COMPOSER_TESTNETS[name];
  const url = process.env.BAG_TESTNET_RPC_URL || rpcUrl;
  const transport = http(url, { retryCount: 6 });

  let pub = createPublicClient({ transport }) as PublicClient;
  assert.equal(await pub.getChainId(), chainId, 'the node is on another chain');
  let payer: WalletClient;
  if (live) {
    const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
    if (!key) throw new Error('--live needs BAG_TESTNET_PRIVATE_KEY.');
    const chain = defineChain({ id: chainId, name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    pub = createPublicClient({ chain, transport }) as PublicClient;
    payer = createWalletClient({ account: privateKeyToAccount(key, { nonceManager }), chain, transport });
  } else {
    const { viem } = await network.create({ network: 'robinhoodFork', override: { forking: { url } } } as never);
    pub = (await viem.getPublicClient()) as unknown as PublicClient;
    payer = (await viem.getWalletClients())[0] as unknown as WalletClient;
  }
  const from = payer.account!.address;
  const started = await pub.getBalance({ address: from });
  console.log(`${name} (${chainId}), ${live ? 'LIVE' : 'local copy'}, fee payer ${from}, ${formatEther(started)} test ETH`);
  const mined = async (label: string, sent: Promise<Hex>) => {
    const hash = await sent;
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    console.log(`OK   ${label}: ${receipt.gasUsed} gas${live ? ` ${explorer}/tx/${hash}` : ''}`);
    // Public nodes sit behind a balancer: give the others time to see this block before reading from one of them.
    if (live) await new Promise((done) => setTimeout(done, 2_500));
    return receipt;
  };
  const balance = (token: Hex) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] });

  const initcode = `0x${readFileSync('contracts/quantum/lean-sphincs/leansphincs_initcode.hex', 'utf8').trim()}` as Hex;
  const verifier = option('--verifier') ?? (await mined('deploy the leanSPHINCS verifier', payer.sendTransaction({ data: initcode } as never))).contractAddress!;
  // Both keys are thrown away with this process.
  const [owner, thief] = [leanSphincsKey(randomBytes(32)), leanSphincsKey(randomBytes(32))];
  const me = getAddress((await mined('deploy the quantum account', payer.deployContract({ ...artifact, args: [entryPoint07Address, verifier, bytesToHex(owner.publicKey)] } as never))).contractAddress!);
  console.log(`     verifier ${getAddress(verifier)}\n     quantum account ${me}`);
  await mined('give the account 0.00003 ETH', payer.sendTransaction({ to: me, value: SPEND } as never));

  const deps: ComposeDeps = {
    client: pub,
    composer,
    // `chain` only picks the hook list and the price source; neither is used here.
    search: { chain: 'robinhood', venues, quote: createRouteQuoter(pub, venues) },
    now: () => Date.now() + (live ? 0 : 3_600_000),
    referenceImpactBps: async () => null,
  };
  const legs = tokens.map((address, i) => ({ address, symbol: address, weightBps: Math.floor(10000 / tokens.length) + (i === 0 ? 10000 % tokens.length : 0) }));
  const buy = await composePurchase({ chain: 'robinhood', signerAddress: me, slippageBps: 100, apiKey: '', inputTokenAddress: zeroAddress, inputAmountRaw: SPEND.toString(), legs }, deps);
  assert.equal(buy.approvals.length, 0, 'paying with ETH needs no approval');
  const call = { target: buy.transactionRequest.to as Hex, value: BigInt(buy.transactionRequest.value), data: buy.transactionRequest.data as Hex };
  const pair = (high: number, low: number) => concat([pad(toHex(high), { size: 16 }), pad(toHex(low), { size: 16 })]);
  const op = {
    sender: me,
    nonce: await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'getNonce', args: [me, ZERO] }),
    initCode: '0x' as Hex,
    callData: encodeFunctionData({ abi: artifact.abi, functionName: 'execute', args: [[call]] }),
    accountGasLimits: pair(400_000, 1_500_000),
    preVerificationGas: ZERO,
    // Zero: the payer covers the network fee and the account owes nothing.
    gasFees: pair(0, 0),
    paymasterAndData: '0x' as Hex,
    signature: '0x' as Hex,
  };
  const opHash = await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'getUserOpHash', args: [op] });
  const request = (key: LeanSphincsKey) => ({
    address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'handleOps', account: payer.account,
    args: [[{ ...op, signature: bytesToHex(key.sign(hexToBytes(concat([stringToHex('BAG-UOP1'), opHash])))) }], from], gas: BigInt(3_000_000),
  }) as const;
  // Refusals are simulated, never sent.
  await assert.rejects(pub.simulateContract(request(thief)), /AA24/);
  console.log('OK   another key is refused by the EntryPoint (AA24 signature error)');

  const before = await Promise.all(tokens.map(balance));
  const signed = request(owner);
  const receipt = await mined(`the quantum account buys ${tokens.length} tokens`, payer.writeContract(signed as never));
  const event = receipt.logs.find((l) => l.address.toLowerCase() === entryPoint07Address.toLowerCase() && l.topics[1] === opHash);
  assert(event, 'the EntryPoint reported no result');
  for (const [i, t] of tokens.entries()) assert((await balance(t)) > before[i], `${t} did not arrive`);
  assert.equal(await pub.getBalance({ address: me }), ZERO);
  console.log('OK   every token arrived in the quantum account');
  await assert.rejects(pub.simulateContract(signed), /AA25/);
  console.log('OK   the same signature does not work twice (AA25 invalid nonce)');
  console.log(`spent ${formatEther(started - (await pub.getBalance({ address: from })))} test ETH in all`);
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 8).map((l) => l.slice(0, 300)).join('\n'));
  process.exit(1);
});
