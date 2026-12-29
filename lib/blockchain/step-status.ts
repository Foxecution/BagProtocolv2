import { decodeEventLog, parseAbiItem } from 'viem';
import { AssetIdentity, ChainId } from '@/types/basket-protocol';
import { PurchaseIntentFailureCode } from '@/types/purchase-intent';
import { isNativeAssetIdentity } from '@/lib/domain/basket-protocol/asset-identity';
import { getChainPublicClient, hasRpcEndpoint } from '@/lib/blockchain/rpc/clients';
import { isBagChain } from '@/lib/config/chains';

// -----------------------------------------------------------------------------
// Server-side verification of one step that ran as its own transaction, read
// from the chain. A successful transaction into the right token is NOT proof that
// THIS intent ran: anyone's transfer would pass, and the intent would then mint
// its full quoted shares. So the transaction is bound to the intent, and any
// mismatch is VERIFICATION_FAILED (fail closed).
//
// Uniqueness of the txHash across intents is enforced separately
// (claim_intent_tx_hash). Steps of one shared transaction are checked by
// composer-status.ts instead.
// -----------------------------------------------------------------------------

export type TrackedStepOutcome =
  | { kind: 'PENDING'; substatus: string | null }
  | {
      kind: 'DONE';
      receivedAsset: AssetIdentity;
      receivedAmountRaw: string | null;
      matchesExpectedAsset: boolean;
    }
  | { kind: 'FAILED'; failureCode: PurchaseIntentFailureCode; message: string };

export interface TrackStepStatusInput {
  txHash: string;
  sourceChain: ChainId;
  destinationChain: ChainId;
  /** The registry-verified asset this step expects to receive. */
  expectedOutputAsset: AssetIdentity;
  /** The intent's own wallet, never a client value. It must have sent the transaction and received its output. */
  expectedWallet: string;
  /** The asset this step spends and the exact amount it was quoted for. */
  expectedInputAsset: AssetIdentity;
  expectedInputAmountRaw: string;
  /** The step's quoted minimum output; null skips only this one check. */
  minOutputRaw: string | null;
}

const PENDING: TrackedStepOutcome = { kind: 'PENDING', substatus: null };
const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

const same = (a: string | undefined, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

function verificationFailed(message: string): TrackedStepOutcome {
  return { kind: 'FAILED', failureCode: 'VERIFICATION_FAILED', message };
}

/**
 * DONE only when the transaction succeeded, was sent by the intent's wallet, spent at least the step's input, and
 * paid that wallet the expected token, at least the step's minimum. PENDING while the chain has no answer yet.
 */
export async function trackStepStatus(input: TrackStepStatusInput): Promise<TrackedStepOutcome> {
  if (input.sourceChain !== input.destinationChain) return verificationFailed('A step cannot move value between networks.');
  if (!isBagChain(input.sourceChain) || !hasRpcEndpoint(input.sourceChain)) return PENDING;
  const client = getChainPublicClient(input.sourceChain);

  let receipt;
  let tx;
  try {
    receipt = await client.getTransactionReceipt({ hash: input.txHash as `0x${string}` });
    tx = await client.getTransaction({ hash: input.txHash as `0x${string}` });
  } catch {
    return PENDING; // not mined yet, or the node could not be read
  }

  if (receipt.status !== 'success') {
    return { kind: 'FAILED', failureCode: 'TRANSACTION_REVERTED', message: 'The swap transaction reverted on-chain.' };
  }
  if (!same(tx.from, input.expectedWallet)) {
    return verificationFailed(`transaction was sent by ${tx.from}, not the intent's wallet ${input.expectedWallet}`);
  }

  const wallet = input.expectedWallet.toLowerCase();
  const inputToken = input.expectedInputAsset.address.toLowerCase();
  const outputToken = input.expectedOutputAsset.address.toLowerCase();
  let spent = BigInt(0);
  let received = BigInt(0);
  for (const log of receipt.logs) {
    let decoded;
    try {
      decoded = decodeEventLog({ abi: [TRANSFER_EVENT], data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    const token = log.address.toLowerCase();
    if (token === inputToken && decoded.args.from.toLowerCase() === wallet) spent += decoded.args.value;
    if (token === outputToken && decoded.args.to.toLowerCase() === wallet) received += decoded.args.value;
  }
  if (isNativeAssetIdentity(input.expectedInputAsset)) spent = tx.value;

  if (spent < BigInt(input.expectedInputAmountRaw)) {
    return verificationFailed(`Transaction spent ${spent}, less than this step's ${input.expectedInputAmountRaw}.`);
  }
  if (received === BigInt(0)) {
    return verificationFailed('Transaction did not deliver the expected output token to the intent\'s wallet.');
  }
  if (input.minOutputRaw !== null && received < BigInt(input.minOutputRaw)) {
    return verificationFailed(`Received ${received}, below this step's minimum ${input.minOutputRaw}.`);
  }

  return {
    kind: 'DONE',
    receivedAsset: input.expectedOutputAsset,
    receivedAmountRaw: received.toString(),
    matchesExpectedAsset: true,
  };
}
