import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { bytesToHex, concat, encodeFunctionData, hexToBytes, stringToHex, type Hex } from 'viem';
import { QUANTUM_ACCOUNT_BYTECODE } from '../../stellar/app/src/quantum-account-bytecode';
import { leanSphincsKey } from '../../stellar/app/src/lean-sphincs';

// Made by the upstream reference signer (evm/sphincs.py), see stellar/app/src/lean-sphincs.ts.
const reference = JSON.parse(readFileSync('contracts/test/vectors/lean-sphincs.json', 'utf8')) as Record<'seed' | 'hash' | 'publicKey' | 'signature', Hex>;
const INITCODE = `0x${readFileSync('contracts/quantum/lean-sphincs/leansphincs_initcode.hex', 'utf8').trim()}` as Hex;
const key = leanSphincsKey(hexToBytes(reference.seed));

describe('QuantumAccount', async () => {
  const { viem } = await network.create();
  const pub = await viem.getPublicClient();
  // The first wallet plays the EntryPoint; scripts/quantum/buy-on-testnet.ts uses the real one.
  const [entryPoint, stranger] = await viem.getWalletClients();
  const { contractAddress: verifier } = await pub.waitForTransactionReceipt({ hash: await entryPoint.sendTransaction({ data: INITCODE }) });
  const account = await viem.deployContract('QuantumAccount', [entryPoint.account.address, verifier!, reference.publicKey]);

  const op = (signature: Hex) => ({
    sender: account.address, nonce: BigInt(0), initCode: '0x', callData: '0x', accountGasLimits: `0x${'0'.repeat(64)}`,
    preVerificationGas: BigInt(0), gasFees: `0x${'0'.repeat(64)}`, paymasterAndData: '0x', signature,
  }) as const;
  const validate = async (signature: Hex, hash = reference.hash) => (await account.simulate.validateUserOp([op(signature), hash, BigInt(0)])).result;

  it('is the contract the wallet page deploys', () => {
    const { bytecode } = JSON.parse(readFileSync('artifacts/contracts/quantum/QuantumAccount.sol/QuantumAccount.json', 'utf8')) as { bytecode: string };
    assert.ok(QUANTUM_ACCOUNT_BYTECODE === bytecode, 'run npx tsx scripts/quantum/build-account-bytecode.ts');
  });

  it('signs exactly like the reference signer', () => {
    assert.equal(bytesToHex(key.publicKey), reference.publicKey);
    assert.equal(bytesToHex(key.sign(hexToBytes(concat([stringToHex('BAG-UOP1'), reference.hash])))), reference.signature);
  });

  it("accepts the owner's signature and nothing else", async () => {
    assert.equal(await account.read.owner(), reference.publicKey);
    assert.equal(await validate(reference.signature), BigInt(0));
    assert.equal(await validate(reference.signature, `0x${'11'.repeat(32)}`), BigInt(1), 'another operation');
    const last = reference.signature.endsWith('0') ? '1' : '0';
    assert.equal(await validate(`${reference.signature.slice(0, -1)}${last}` as Hex), BigInt(1), 'one changed digit');
    assert.equal(await validate('0x'), BigInt(1), 'no signature');
    assert.equal(await validate(`${reference.signature}00`), BigInt(1), 'too long');
    // Signed by the owner's key, but without this account's domain.
    const undomained = bytesToHex(key.sign(hexToBytes(concat([`0x${'00'.repeat(8)}`, reference.hash]))));
    assert.equal(await validate(undomained), BigInt(1), 'another domain');
  });

  it('obeys only the EntryPoint', async () => {
    const as = { account: stranger.account };
    await assert.rejects(account.write.execute([[]], as), /NotEntryPoint/);
    await assert.rejects(account.simulate.validateUserOp([op(reference.signature), reference.hash, BigInt(0)], as), /NotEntryPoint/);
  });

  it('runs all calls or none, and pays the EntryPoint what is missing', async () => {
    await stranger.sendTransaction({ to: account.address, value: BigInt(100) });
    const to = '0x00000000000000000000000000000000000000aa';
    const bad = { target: account.address, value: BigInt(0), data: encodeFunctionData({ abi: account.abi, functionName: 'execute', args: [[]] }) };
    await assert.rejects(account.write.execute([[{ target: to, value: BigInt(40), data: '0x' }, bad]]), /NotEntryPoint/);
    assert.equal(await pub.getBalance({ address: to }), BigInt(0));
    await account.write.execute([[{ target: to, value: BigInt(40), data: '0x' }]]);
    assert.equal(await pub.getBalance({ address: to }), BigInt(40));
    await account.write.validateUserOp([op(reference.signature), reference.hash, BigInt(10)]);
    assert.equal(await pub.getBalance({ address: account.address }), BigInt(50));
  });

  it('refuses a verifier with other code and a malformed key', async () => {
    await assert.rejects(viem.deployContract('QuantumAccount', [entryPoint.account.address, account.address, reference.publicKey]), /InvalidVerifierCodehash/);
    await assert.rejects(viem.deployContract('QuantumAccount', [entryPoint.account.address, verifier!, '0x1234']), /BadPublicKey/);
  });
});
