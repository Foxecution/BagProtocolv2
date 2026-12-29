import { decodeEventLog, encodeFunctionData, getAddress, pad, parseAbi, parseEventLogs, slice, zeroHash, type Hex } from 'viem';
import { BAG_COURIER_ABI } from '../../bag-arrival/order';
import { evm, isEvm, nameOf } from '../networks';
import { BridgeRouterError, type Carrier } from '../types';

// ETH through BagCourier and LayerZero. LayerZero's executor pays the ETH out and charges about a fifth for it, so
// this is the last resort: it is here because nothing else reaches Robinhood Chain's test network.

const ENDPOINT_ABI = parseAbi([
  'event PacketSent(bytes encodedPayload, bytes options, address sendLibrary)',
  'function lazyInboundNonce(address receiver, uint32 srcEid, bytes32 sender) view returns (uint64)',
  'function inboundNonce(address receiver, uint32 srcEid, bytes32 sender) view returns (uint64)',
  'function inboundPayloadHash(address receiver, uint32 srcEid, bytes32 sender, uint64 nonce) view returns (bytes32)',
]);
const ZERO = BigInt(0);

export const layerzero: Carrier = {
  id: 'layerzero',
  bridge: 'LayerZero',
  party: 'LayerZero: its verifiers and its delivery service',

  refuses(from, to, asset) {
    if (asset !== 'eth') return 'BAG uses it for ETH only.';
    const missing = [from, to].find((n) => !isEvm(n));
    return missing ? `BAG has no LayerZero contract on ${nameOf(missing)}.` : null;
  },

  async quote({ from, to, amount, recipient, payload }) {
    if (!isEvm(from) || !isEvm(to)) throw new BridgeRouterError('Not available here.');
    const [source, target] = [evm(from), evm(to)];
    const args = (drop: bigint) => [target.eid, target.courier, getAddress(recipient), drop, payload] as const;
    const cost = async (drop: bigint) => {
      try {
        return await source.client.readContract({ address: source.courier, abi: BAG_COURIER_ABI, functionName: 'quote', args: args(drop) });
      } catch (error) {
        if (/revert/i.test((error as Error).message)) throw new BridgeRouterError('The amount is above what LayerZero delivers in one transfer.');
        throw error;
      }
    };
    // The cost is a fixed part plus a share of what is delivered, so two prices give the amount that fits.
    const [d1, d2] = [amount / BigInt(4), amount / BigInt(2)];
    if (d1 === ZERO) throw new BridgeRouterError('The amount is too small.');
    const [c1, c2] = await Promise.all([cost(d1), cost(d2)]);
    if (c2 <= c1) throw new BridgeRouterError('LayerZero gave no usable price.');
    const fixed = c1 - ((c2 - c1) * d1) / (d2 - d1);
    // Two percent stays unspent in case the price moves before signing; the contract returns what is left.
    const budget = (amount * BigInt(98)) / BigInt(100) - fixed;
    if (budget <= ZERO) throw new BridgeRouterError('The amount does not even cover the delivery.');
    const drop = (budget * (d2 - d1)) / (c2 - c1);
    await cost(drop);
    return {
      received: drop, minimum: drop, seconds: 15, needsClaim: false, warnings: [],
      calls: [{ kind: 'evm', network: from, label: 'Send the ETH', to: source.courier, data: encodeFunctionData({ abi: BAG_COURIER_ABI, functionName: 'sendNative', args: args(drop) }), value: amount.toString() }],
    };
  },

  async status({ from, to, sourceTxHash }) {
    if (!isEvm(from) || !isEvm(to)) throw new BridgeRouterError('Not available here.');
    const [source, target] = [evm(from), evm(to)];
    const receipt = await source.client.getTransactionReceipt({ hash: sourceTxHash as Hex }).catch((error: Error) => {
      if (error.name === 'TransactionReceiptNotFoundError') return null;
      throw error;
    });
    if (!receipt) return { state: 'pending' };
    if (receipt.status !== 'success') return { state: 'failed', reason: 'The payment failed. No money was moved.' };
    const [sent] = parseEventLogs({ abi: BAG_COURIER_ABI, logs: receipt.logs, eventName: 'Sent' }).filter((l) => getAddress(l.address) === source.courier);
    const packet = receipt.logs.find((l) => getAddress(l.address) === source.endpoint && isPacket(l));
    if (!sent || !packet) throw new BridgeRouterError('This is not a transfer through BagCourier.');
    if (sent.args.dstEid !== target.eid) throw new BridgeRouterError(`This transfer does not go to ${nameOf(to)}.`);
    const { encodedPayload } = decodeEventLog({ abi: ENDPOINT_ABI, eventName: 'PacketSent', data: packet.data, topics: packet.topics }).args;
    // A packet starts with one byte for its version and eight for its number.
    const nonce = BigInt(slice(encodedPayload, 1, 9));
    const path = [target.courier, source.eid, pad(source.courier, { size: 32 })] as const;
    const read = { address: target.endpoint, abi: ENDPOINT_ABI } as const;
    const [verified, waiting] = await Promise.all([
      target.client.readContract({ ...read, functionName: 'inboundNonce', args: path }),
      target.client.readContract({ ...read, functionName: 'inboundPayloadHash', args: [...path, nonce] }),
    ]);
    // Verified and no longer waiting means delivered. The ETH is paid out in the same transaction.
    if (verified < nonce || waiting !== zeroHash) return { state: 'pending' };
    return { state: 'arrived', asset: 'eth', amountRaw: sent.args.amount.toString(), destinationTxHash: null, payload: sent.args.order };
  },
};

function isPacket(log: { data: Hex; topics: [] | [Hex, ...Hex[]] }): boolean {
  try {
    decodeEventLog({ abi: ENDPOINT_ABI, eventName: 'PacketSent', data: log.data, topics: log.topics });
    return true;
  } catch {
    return false;
  }
}
