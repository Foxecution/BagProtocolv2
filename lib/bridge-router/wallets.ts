'use client';

import { BASE_FEE, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import type { Signer } from '@bagprotocol/stellar';
import { sendComposerTransaction } from '@/lib/blockchain/wallet-client';
import { STELLAR } from '@/lib/config/stellar';
import { evm, isEvm } from './networks';
import { RevertedError } from './transfer';
import { BridgeRouterError, type Call } from './types';

// Sends a route's transactions with the user's own wallets.

/** Public nodes lag behind each other: the next transaction is estimated on one that must know the last. */
const NODES_CATCH_UP_MS = 3_000;

export async function sendWithWallet(call: Call, wallets: { evm: string | null; stellar: Signer | null }): Promise<{ hash: string; mined: Promise<void> }> {
  if (call.kind === 'stellar') {
    if (!wallets.stellar) throw new BridgeRouterError('Connect your Stellar wallet to go on.');
    return sendStellar(call.operationXdr, wallets.stellar);
  }
  if (!wallets.evm || !isEvm(call.network)) throw new BridgeRouterError('Connect your wallet to go on.');
  const { chainId, client } = evm(call.network);
  const hash = await sendComposerTransaction(wallets.evm, { to: call.to, data: call.data, value: call.value, chainId });
  const mined = client.waitForTransactionReceipt({ hash, timeout: 180_000 }).then(async (receipt) => {
    if (receipt.status !== 'success') throw new RevertedError(`${call.label} failed on chain. Nothing was moved.`);
    await new Promise((done) => setTimeout(done, NODES_CATCH_UP_MS));
  });
  return { hash, mined };
}

async function sendStellar(operationXdr: string, signer: Signer) {
  const server = new rpc.Server(STELLAR.rpcUrl);
  const draft = new TransactionBuilder(await server.getAccount(signer.address), { fee: `${Number(BASE_FEE) * 100}`, networkPassphrase: STELLAR.networkPassphrase })
    .addOperation(xdr.Operation.fromXDR(operationXdr, 'base64'))
    .setTimeout(120)
    .build();
  const ready = await server.prepareTransaction(draft);
  const signed = TransactionBuilder.fromXDR(await signer.signTransaction(ready.toXDR(), STELLAR.networkPassphrase), STELLAR.networkPassphrase);
  const sent = await server.sendTransaction(signed);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new BridgeRouterError('The Stellar network did not take the transaction. Nothing was sent. Try again.');
  const mined = server.pollTransaction(sent.hash, { attempts: 60 }).then((done) => {
    if (done.status === 'FAILED') throw new RevertedError('The transaction failed on Stellar. Nothing was moved.');
    if (done.status !== 'SUCCESS') throw new BridgeRouterError('The Stellar network has not confirmed the transaction yet.');
  });
  return { hash: sent.hash, mined };
}
