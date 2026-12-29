import { bytesToHex, hexToBytes, parseAbi, type Hex } from 'viem';
import { IRIS, assertCanReceive, decodeMessage, evmBurnCalls, evmMintCall, planBurn, readPayload, stellarBurnOps, stellarMintOp, type Burn, type CctpMessage } from '../../../packages/stellar-bridge/src/index';
import { cctpChain, evm, isEvm, nameOf } from '../networks';
import { latestLedger, readStellar } from '../stellar';
import { BridgeRouterError, type Call, type Carrier, type NetworkId } from '../types';

// Circle's CCTP: USDC is burned on one network and minted on the other.

const ZERO = BigInt(0);
const TEN = BigInt(10);
/** Stellar counts USDC in 7 decimals, CCTP in 6. */
const toCctp = (network: NetworkId, raw: bigint) => (isEvm(network) ? raw : raw / TEN);
const fromCctp = (network: NetworkId, amount: bigint) => (isEvm(network) ? amount : amount * TEN);

async function circle<T>(path: string): Promise<T | null> {
  const res = await fetch(`${IRIS.testnet}${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new BridgeRouterError(`Circle's service answered ${res.status}. Try again in a minute.`);
  return (await res.json()) as T;
}

const evmCall = (network: NetworkId, label: string, call: { to: string; data: string }): Call => ({ kind: 'evm', network, label, to: call.to as Hex, data: call.data as Hex, value: '0' });

/** The burn a message came from, as far as claiming it needs. */
function burnOf(from: NetworkId, to: NetworkId, m: CctpMessage): Burn {
  return { from: cctpChain(from)!, to: cctpChain(to)!, amount: m.amount, maxFee: m.maxFee, finality: m.minFinality, mintRecipient: m.mintRecipient, destinationCaller: m.destinationCaller, hookData: m.hookData };
}

async function claimed(to: NetworkId, nonce: string): Promise<boolean> {
  const chain = cctpChain(to)!;
  if (chain.kind === 'stellar') return (await readStellar(chain.messageTransmitter, 'is_nonce_used', { bytes: hexToBytes(nonce as Hex) })) === true;
  const used = await evm(to as 'base').client.readContract({ address: chain.messageTransmitter as Hex, abi: parseAbi(['function usedNonces(bytes32) view returns (uint256)']), functionName: 'usedNonces', args: [nonce as Hex] });
  return used !== ZERO;
}

export const cctp: Carrier = {
  id: 'cctp',
  bridge: 'Circle CCTP',
  party: 'Circle, which also issues USDC',

  refuses(from, to, asset) {
    if (asset !== 'stable') return 'It moves USDC only.';
    const missing = [from, to].find((n) => !cctpChain(n));
    return missing ? `Circle does not serve ${nameOf(missing)}.` : null;
  },

  async quote({ from, to, amount: raw, sender, recipient, payload }) {
    const [source, target] = [cctpChain(from)!, cctpChain(to)!];
    const amount = toCctp(from, raw);
    const speed = source.fastSource ? 'fast' : 'standard';
    const fees = (await circle<{ finalityThreshold: number; minimumFee: number }[]>(`/v2/burn/USDC/fees/${source.domain}/${target.domain}`)) ?? [];
    const bps = fees.find((f) => f.finalityThreshold === (speed === 'fast' ? 1000 : 2000))?.minimumFee;
    if (bps === undefined) throw new BridgeRouterError('Circle quotes no fee for this way.');
    // Circle's fee can have a decimal (1.3 is 0.013%). Half as much again leaves room for a change.
    const feeFor = (x: number) => (amount * BigInt(Math.ceil(x * 100)) + BigInt(999_999)) / BigInt(1_000_000);
    const [fee, maxFee] = [feeFor(bps), feeFor(bps * 1.5)];
    if (amount <= maxFee) throw new BridgeRouterError('The amount is too small.');
    if (target.kind === 'stellar' && recipient.startsWith('G')) {
      assertCanReceive(recipient, (await readStellar(target.usdc, 'balance', { address: recipient })) !== null);
    }

    const burn = planBurn({ from: source, to: target, recipient, amount, maxFee, speed, payload: hexToBytes(payload) });
    let calls: Call[];
    if (source.kind === 'stellar') {
      // About 25 minutes to sign both.
      const ops = stellarBurnOps(burn, sender, (await latestLedger()) + 300);
      calls = ops.map((op, i) => ({ kind: 'stellar', network: 'stellar', label: i === 0 ? 'Approve the USDC' : 'Send the USDC', operationXdr: op.toXDR('base64') }));
    } else {
      calls = evmBurnCalls(burn).map((call, i) => evmCall(from, i === 0 ? 'Approve the USDC' : 'Send the USDC', call));
    }
    return { received: fromCctp(to, amount - fee), minimum: fromCctp(to, amount - maxFee), seconds: 20, needsClaim: true, calls, warnings: [] };
  },

  async status({ from, to, sourceTxHash }) {
    const found = await circle<{ messages: { status: string; message: string; attestation: string; eventNonce: string; destinationMintTxHash?: string | null }[] }>(
      `/v2/messages/${cctpChain(from)!.domain}?transactionHash=${encodeURIComponent(sourceTxHash)}`
    );
    const signed = found?.messages.find((m) => m.status === 'complete');
    if (!signed) return { state: 'pending' };
    const message = decodeMessage(signed.message);
    if (message.destinationDomain !== cctpChain(to)!.domain) throw new BridgeRouterError(`This transfer does not go to ${nameOf(to)}.`);
    const result = {
      asset: 'stable' as const,
      amountRaw: fromCctp(to, message.amount - message.feeExecuted).toString(),
      payload: bytesToHex(readPayload(message, cctpChain(to)!)),
    };
    if (await claimed(to, signed.eventNonce)) return { state: 'arrived', destinationTxHash: signed.destinationMintTxHash ?? null, ...result };
    const burn = burnOf(from, to, message);
    const claim: Call = isEvm(to)
      ? evmCall(to, 'Receive the USDC', evmMintCall(burn, signed.message, signed.attestation))
      : { kind: 'stellar', network: 'stellar', label: 'Receive the USDC', operationXdr: stellarMintOp(burn, signed.message, signed.attestation).toXDR('base64') };
    return { state: 'needsClaim', claim, ...result };
  },
};
