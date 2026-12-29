import { Account, Address, BASE_FEE, Contract, TransactionBuilder, nativeToScVal, rpc, scValToNative } from '@stellar/stellar-sdk';
import { CHAINS } from '../../packages/stellar-bridge/src/index';

const server = new rpc.Server('https://soroban-testnet.stellar.org');
// Any address will do for a read. This one belongs to nobody.
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export const latestLedger = async (): Promise<number> => (await server.getLatestLedger()).sequence;

/** Calls a contract without sending anything. Null when the call fails, for example for a missing trustline. */
export async function readStellar(contract: string, method: string, arg: { address: string } | { bytes: Uint8Array }): Promise<unknown> {
  const value = 'address' in arg ? new Address(arg.address).toScVal() : nativeToScVal(arg.bytes, { type: 'bytes' });
  const tx = new TransactionBuilder(new Account(READER, '0'), { fee: BASE_FEE, networkPassphrase: CHAINS.testnet.stellar.passphrase })
    .addOperation(new Contract(contract).call(method, value))
    .setTimeout(60)
    .build();
  const result = await server.simulateTransaction(tx);
  return rpc.Api.isSimulationSuccess(result) && result.result ? scValToNative(result.result.retval) : null;
}
