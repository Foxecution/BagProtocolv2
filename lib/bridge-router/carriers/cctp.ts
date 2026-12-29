import { bytesToHex, concat, encodeFunctionData, erc20Abi, hexToBytes, isAddressEqual, pad, parseAbi, size, slice, stringToHex, toHex, type Hex } from 'viem';
import { IRIS, assertCanReceive, decodeMessage, evmBurnCalls, evmMintCall, planBurn, readPayload, stellarBurnOps, stellarMintOp, type Burn, type CctpMessage } from '../../../packages/stellar-bridge/src/index';
import { decodeOrder } from '../../bag-arrival/order';
import { cctpChain, evm, isEvm, nameOf } from '../networks';
import { latestLedger, readStellar } from '../stellar';
import { BridgeRouterError, type Call, type Carrier, type NetworkId } from '../types';

// Circle's CCTP: USDC is burned on one network and minted on the other.

const LANDING_ABI = parseAbi(['function execute(bytes message, bytes attestation)']);
/** Circle's TokenMessengerWithFees: the delivery is paid for with the burn. */
const WITH_FEES: Hex = '0x8745D906D67C346E5eb1aEEED38Eb87F34DF0C0A';
const WITH_FEES_ABI = parseAbi(['function depositForBurnWithHookAndFees(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, bytes hookData, (bytes signedQuote, address refundAddress) claim) payable']);

const ZERO = BigInt(0);
const TEN = BigInt(10);
/** Stellar counts USDC in 7 decimals, CCTP in 6. */
const toCctp = (network: NetworkId, raw: bigint) => (isEvm(network) ? raw : raw / TEN);
const fromCctp = (network: NetworkId, amount: bigint) => (isEvm(network) ? amount : amount * TEN);

async function circle<T>(path: string, body?: unknown): Promise<T | null> {
  const res = await fetch(`${IRIS.testnet}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  if (res.status === 404) return null;
  // Circle prices a delivery by trying it, and there is a limit to what it takes on.
  if (body && !res.ok && /priced|PRICING/.test(await res.clone().text())) throw new BridgeRouterError('Circle does not deliver a purchase this large. Fewer assets may work.');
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

// Hooks are frames: 24 bytes of name, 4 of version, 4 of length, then the content (contracts/arrival/BagLanding.sol).
const HEADER = 32;
const ORDER = stringToHex('bag-order', { size: 24 });
const frame = (name: Hex, content: Hex) => concat([name, toHex(1, { size: 4 }), toHex(size(content), { size: 4 }), content]);
/**
 * Gas for the purchase, about 100,000 above what was measured on both networks for one to five assets with one to seven
 * swaps. Most of it creates the order's own address. Circle asks more for more, and stops pricing at about 3M. With too
 * little the money waits for a second try or a refund.
 */
export const purchaseGas = (order: Hex) => {
  const { shares } = decodeOrder(order);
  return 1_400_000 + 40_000 * shares.length + 205_000 * shares.reduce((n, s) => n + s.hops.length, 0);
};
export const landingHooks = (order: Hex) => concat([frame(stringToHex('cctp-forward', { size: 24 }), '0x'), frame(ORDER, concat([toHex(purchaseGas(order), { size: 4 }), order]))]);
/** The order without its gas, or 0x. */
export function orderInHooks(hooks: Hex): Hex {
  for (let at = 0; size(hooks) >= at + HEADER; ) {
    const end = at + HEADER + Number(slice(hooks, at + 28, at + HEADER));
    if (end > size(hooks)) break;
    if (slice(hooks, at, at + 24) === ORDER) return end > at + HEADER + 4 ? slice(hooks, at + HEADER + 4, end) : '0x';
    at = end;
  }
  return '0x';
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
    const found = await circle<{ messages: { status: string; message: string; attestation: string; eventNonce: string; destinationMintTxHash?: string | null; forwardState?: string }[] }>(
      `/v2/messages/${cctpChain(from)!.domain}?transactionHash=${encodeURIComponent(sourceTxHash)}`
    );
    const signed = found?.messages.find((m) => m.status === 'complete');
    if (!signed) return { state: 'pending' };
    const message = decodeMessage(signed.message);
    if (message.destinationDomain !== cctpChain(to)!.domain) throw new BridgeRouterError(`This transfer does not go to ${nameOf(to)}.`);
    const hooks = bytesToHex(readPayload(message, cctpChain(to)!));
    const order = orderInHooks(hooks);
    const payload = order === '0x' ? hooks : order;
    const result = {
      asset: 'stable' as const,
      amountRaw: fromCctp(to, message.amount - message.feeExecuted).toString(),
      payload,
    };
    if (await claimed(to, signed.eventNonce)) return { state: 'arrived', destinationTxHash: signed.destinationMintTxHash ?? null, ...result };
    const landing = isEvm(to) ? evm(to).landing : null;
    if (landing && isAddressEqual(slice(bytesToHex(message.destinationCaller), 12), landing)) {
      // Circle delivers it. If it gives up, anyone can do the same.
      if (signed.forwardState !== 'FAILED') return { state: 'pending' };
      const data = encodeFunctionData({ abi: LANDING_ABI, functionName: 'execute', args: [signed.message as Hex, signed.attestation as Hex] });
      return { state: 'needsClaim', claim: evmCall(to, 'Receive the USDC and buy the basket', { to: landing, data }), ...result };
    }
    const burn = burnOf(from, to, message);
    const claim: Call = isEvm(to)
      ? evmCall(to, 'Receive the USDC', evmMintCall(burn, signed.message, signed.attestation))
      : { kind: 'stellar', network: 'stellar', label: 'Receive the USDC', operationXdr: stellarMintOp(burn, signed.message, signed.attestation).toXDR('base64') };
    return { state: 'needsClaim', claim, ...result };
  },
};

/** The same bridge, with Circle's delivery service buying the basket on arrival. The payer signs on one network only. */
export const cctpDelivered: Carrier = {
  id: 'cctp-delivered',
  bridge: 'Circle CCTP with delivery',
  party: 'Circle, which also issues USDC and sends the last transaction',

  refuses(from, to, asset, basket) {
    if (!basket) return 'It is for buying a basket.';
    const refusal = cctp.refuses(from, to, asset, basket);
    if (refusal) return refusal;
    const other = [from, to].find((n) => !isEvm(n));
    if (other) return `Circle's delivery is not used with ${nameOf(other)}.`;
    return evm(to as 'base').landing ? null : `BAG has no landing contract on ${nameOf(to)}.`;
  },

  async quote({ from, to, amount, sender, recipient, payload }) {
    const [source, landing, domain] = [evm(from as 'base'), evm(to as 'base').landing!, cctpChain(to)!.domain];
    const [caller, hookData] = [pad(landing, { size: 32 }), landingHooks(payload)];
    const ask = async (burn: bigint) => {
      const body = { amount: `${burn}`, feeToken: source.stable, requests: [{ type: 'FORWARD', params: { hookData, destinationCaller: caller } }, { type: 'PRE_FINALITY' }] };
      const q = await circle<{ signedQuote: Hex; feeTotalAmount: string; expiry: { expiresAt: number } }>(`/v2/quote/burn/usdc/${cctpChain(from)!.domain}/${domain}`, body);
      if (!q) throw new BridgeRouterError('Circle does not deliver this way.');
      return q;
    };
    const first = BigInt((await ask(amount)).feeTotalAmount);
    // Room for the fee to rise between approving and paying. What is not needed stays with the payer.
    const burn = amount - (first * BigInt(115)) / BigInt(100);
    if (burn <= ZERO) throw new BridgeRouterError('The amount does not cover Circle’s delivery fee.');
    const { signedQuote, feeTotalAmount, expiry } = await ask(burn);
    if (burn + BigInt(feeTotalAmount) > amount) throw new BridgeRouterError('Circle’s fee is changing right now. Try again.');
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [WITH_FEES, amount] });
    const pay = encodeFunctionData({ abi: WITH_FEES_ABI, functionName: 'depositForBurnWithHookAndFees', args: [burn, domain, pad(recipient as Hex, { size: 32 }), source.stable, caller, hookData, { signedQuote, refundAddress: sender as Hex }] });
    return {
      received: burn, minimum: burn, seconds: 20, needsClaim: false, buysBasket: true, expiresAt: expiry.expiresAt, warnings: [],
      calls: [evmCall(from, 'Approve the USDC', { to: source.stable, data: approve }), evmCall(from, 'Send the USDC', { to: WITH_FEES, data: pay })],
    };
  },

  status: cctp.status,
};
