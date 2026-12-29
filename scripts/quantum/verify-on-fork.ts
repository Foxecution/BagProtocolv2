/**
 * An account with only a post-quantum key buys a basket through BagComposer, on a local copy of a live chain: the real
 * EntryPoint, pools and tokens, but nothing is sent to the network and no key is needed.
 *
 *   npx hardhat compile
 *   npx tsx scripts/quantum/verify-on-fork.ts <robinhood|base> <token> <token> [<token> ...]
 */
import '../load-env';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { bytesToHex, concat, createPublicClient, encodeFunctionData, erc20Abi, formatUnits, getAddress, hexToBytes, http, pad, stringToHex, toHex, zeroAddress, type Hex, type PublicClient } from 'viem';
import { entryPoint07Abi, entryPoint07Address } from 'viem/account-abstraction';
import { composePurchase, routeSearch, type ComposeDeps } from '../../lib/bag-composer/compose';
import { COMPOSER_VENUES, isOwnComposerChain } from '../../lib/bag-composer/config';
import { constructorArgs } from '../../lib/bag-composer/quoter';
import { scriptRpcUrl } from '../rpc-url';
import { leanSphincsKey, type LeanSphincsKey } from './lean-sphincs';

async function main() {
  const [chain = '', ...tokens] = process.argv.slice(2);
  if (!isOwnComposerChain(chain) || tokens.length < 2) throw new Error('usage: verify-on-fork.ts <robinhood|base> <token> <token> [...]');
  const venues = COMPOSER_VENUES[chain];
  const url = scriptRpcUrl(chain);
  const live = createPublicClient({ transport: http(url) }) as PublicClient;
  const { viem } = await network.create({ network: 'robinhoodFork', override: { forking: { url } } } as never);
  const pub = (await viem.getPublicClient()) as unknown as PublicClient;
  const [payer] = await viem.getWalletClients();
  const balance = (token: string, holder: Hex) => pub.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [holder] });

  const composer = await viem.deployContract('BagComposer', constructorArgs(venues) as never);
  const deps: ComposeDeps = { client: pub, composer: getAddress(composer.address), search: routeSearch(chain, live), now: () => Date.now() + 3_600_000, referenceImpactBps: async () => null };
  const initcode = `0x${readFileSync('contracts/quantum/lean-sphincs/leansphincs_initcode.hex', 'utf8').trim()}` as Hex;
  const verifier = await pub.waitForTransactionReceipt({ hash: await payer.sendTransaction({ data: initcode } as never) });
  const [owner, thief] = [leanSphincsKey(randomBytes(32)), leanSphincsKey(randomBytes(32))];
  const account = await viem.deployContract('QuantumAccount', [entryPoint07Address, verifier.contractAddress!, bytesToHex(owner.publicKey)]);
  const me = getAddress(account.address);
  console.log(`OK   quantum account ${me}`);

  // The payer buys stablecoins and gives them to the account, which holds no ETH at all.
  const common = { chain, slippageBps: 100, apiKey: '' } as const;
  const start = await composePurchase({ ...common, signerAddress: payer.account.address, inputTokenAddress: zeroAddress, inputAmountRaw: '100000000000000000', legs: [{ address: venues.stable, symbol: 'stable', weightBps: 10000 }] }, deps);
  await payer.sendTransaction({ to: start.transactionRequest.to as Hex, data: start.transactionRequest.data as Hex, value: BigInt(start.transactionRequest.value) } as never);
  const spend = await balance(venues.stable, payer.account.address);
  await payer.writeContract({ address: venues.stable, abi: erc20Abi, functionName: 'transfer', args: [me, spend] } as never);

  const legs = tokens.map((address, i) => ({ address, symbol: address, weightBps: Math.floor(10000 / tokens.length) + (i === 0 ? 10000 % tokens.length : 0) }));
  const buy = await composePurchase({ ...common, signerAddress: me, inputTokenAddress: venues.stable, inputAmountRaw: spend.toString(), legs }, deps);
  const calls = [
    ...buy.approvals.map((a) => ({ target: a.token as Hex, value: BigInt(0), data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.spender as Hex, BigInt(a.amountRaw)] }) })),
    { target: buy.transactionRequest.to as Hex, value: BigInt(buy.transactionRequest.value), data: buy.transactionRequest.data as Hex },
  ];
  const gas = (high: number, low: number) => concat([pad(toHex(high), { size: 16 }), pad(toHex(low), { size: 16 })]);
  const op = {
    sender: me,
    nonce: await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'getNonce', args: [me, BigInt(0)] }),
    initCode: '0x' as Hex,
    callData: encodeFunctionData({ abi: account.abi, functionName: 'execute', args: [calls] }),
    accountGasLimits: gas(400_000, 3_000_000),
    preVerificationGas: BigInt(0),
    // Zero: the payer covers the network fee and the account owes nothing.
    gasFees: gas(0, 0),
    paymasterAndData: '0x' as Hex,
    signature: '0x' as Hex,
  };
  const hash = await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'getUserOpHash', args: [op] });
  const submit = async (key: LeanSphincsKey) => {
    const signature = bytesToHex(key.sign(hexToBytes(concat([stringToHex('BAG-UOP1'), hash]))));
    return pub.waitForTransactionReceipt({
      hash: await payer.writeContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'handleOps', args: [[{ ...op, signature }], payer.account.address], gas: BigInt(6_000_000) } as never),
    });
  };

  await assert.rejects(submit(thief), /AA24/);
  assert.equal(await balance(venues.stable, me), spend);
  console.log("OK   another key is refused by the EntryPoint (AA24 signature error), balance unchanged");
  const before = await Promise.all(tokens.map((t) => balance(t, me)));
  const receipt = await submit(owner);
  assert.equal(receipt.status, 'success');
  assert.equal(await balance(venues.stable, me), BigInt(0));
  for (const [i, t] of tokens.entries()) assert.ok((await balance(t, me)) > before[i], `${t} did not arrive`);
  console.log(`OK   bought ${tokens.length} tokens with ${formatUnits(spend, 6)} of the stablecoin: ${receipt.gasUsed} gas, signature included`);
  await assert.rejects(submit(owner), /AA25/);
  console.log('OK   the same signature does not work twice (AA25 invalid nonce)');
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 8).map((l) => l.slice(0, 300)).join('\n'));
  process.exit(1);
});
