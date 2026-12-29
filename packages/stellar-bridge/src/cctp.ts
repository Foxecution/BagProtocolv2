import { StrKey } from "@stellar/stellar-sdk";
import type { Chain } from "./chains";
import { addressBytes, concat, fromHex, readUint, toHex, uint } from "./bytes";
import { BridgeError } from "./errors";

export const FAST = 1000;
export const STANDARD = 2000;

export interface BurnRequest {
  from: Chain;
  to: Chain;
  /** Who receives the USDC: 0x… on EVM, G… or C… on Stellar. */
  recipient: string;
  /** In 6 decimals, the unit CCTP uses on every chain. */
  amount: bigint;
  /** Most the transfer may cost, in 6 decimals. Read the current fee from Circle first. */
  maxFee: bigint;
  speed?: "fast" | "standard";
  /**
   * Travels inside the burn, for example the order the money is for. It stays
   * readable from the burn transaction, so nothing has to be stored elsewhere.
   */
  payload?: Uint8Array;
}

/** The burn's arguments, in one form for both kinds of source chain. */
export interface Burn {
  from: Chain;
  to: Chain;
  amount: bigint;
  maxFee: bigint;
  finality: number;
  mintRecipient: Uint8Array;
  destinationCaller: Uint8Array;
  hookData: Uint8Array;
}

/**
 * Tells Circle's forwarder on Stellar whom to pay: 24 zero bytes, version 0,
 * the length of the address, the address as text.
 */
export function forwarderHook(recipient: string): Uint8Array {
  const text = new TextEncoder().encode(recipient);
  return concat(new Uint8Array(24), uint(0, 4), uint(text.length, 4), text);
}

export function planBurn({ from, to, recipient, amount, maxFee, speed = "standard", payload = new Uint8Array() }: BurnRequest): Burn {
  if (from.domain === to.domain) throw new BridgeError("INVALID_INPUT", "Source and destination are the same chain.");
  if (amount <= BigInt(0)) throw new BridgeError("INVALID_INPUT", "Amount must be positive.");
  if (maxFee < BigInt(0) || maxFee >= amount) throw new BridgeError("INVALID_INPUT", "The fee limit must be below the amount.");
  if (speed === "fast" && !from.fastSource) {
    throw new BridgeError("INVALID_INPUT", `${from.name} has no Fast Transfer; its standard transfer is already quick.`);
  }
  const base = { from, to, amount, maxFee, finality: speed === "fast" ? FAST : STANDARD };
  if (to.kind === "stellar") {
    if (!StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidContract(recipient)) {
      throw new BridgeError("INVALID_INPUT", "The recipient must be a Stellar G… or C… address.");
    }
    // Both must be the forwarder. Anything else locks the USDC permanently.
    const forwarder = addressBytes(to.forwarder);
    return { ...base, mintRecipient: forwarder, destinationCaller: forwarder, hookData: concat(forwarderHook(recipient), payload) };
  }
  if (!/^0x[0-9a-f]{40}$/i.test(recipient) || /^0x0{40}$/.test(recipient)) {
    throw new BridgeError("INVALID_INPUT", "The recipient must be an EVM address.");
  }
  // Zero caller: anyone may deliver the message, so nobody can block it.
  return { ...base, mintRecipient: addressBytes(recipient), destinationCaller: new Uint8Array(32), hookData: payload };
}

export interface CctpMessage {
  sourceDomain: number;
  destinationDomain: number;
  nonce: string;
  destinationCaller: Uint8Array;
  minFinality: number;
  finalityExecuted: number;
  burnToken: Uint8Array;
  mintRecipient: Uint8Array;
  amount: bigint;
  sender: Uint8Array;
  maxFee: bigint;
  feeExecuted: bigint;
  hookData: Uint8Array;
}

/** The `payload` of a burn, read back from its message. */
export function readPayload(message: CctpMessage, to: Chain): Uint8Array {
  if (to.kind !== "stellar") return message.hookData;
  return message.hookData.slice(32 + Number(readUint(message.hookData.slice(28, 32))));
}

const BODY = 148;
const HOOK = BODY + 228;

export function decodeMessage(hex: string): CctpMessage {
  const b = fromHex(hex);
  if (b.length < HOOK) throw new BridgeError("MESSAGE_MISMATCH", "The message is too short.");
  const num = (at: number, size: number) => readUint(b.slice(at, at + size));
  if (num(0, 4) !== BigInt(1) || num(BODY, 4) !== BigInt(1)) throw new BridgeError("MESSAGE_MISMATCH", "Not a CCTP V2 message.");
  return {
    sourceDomain: Number(num(4, 4)),
    destinationDomain: Number(num(8, 4)),
    nonce: toHex(b.slice(12, 44)),
    destinationCaller: b.slice(108, 140),
    minFinality: Number(num(140, 4)),
    finalityExecuted: Number(num(144, 4)),
    burnToken: b.slice(BODY + 4, BODY + 36),
    mintRecipient: b.slice(BODY + 36, BODY + 68),
    amount: num(BODY + 68, 32),
    sender: b.slice(BODY + 100, BODY + 132),
    maxFee: num(BODY + 132, 32),
    feeExecuted: num(BODY + 164, 32),
    hookData: b.slice(HOOK),
  };
}

/** Checks that the attested message is the burn we made, before anyone pays to deliver it. */
export function assertMatches(hex: string, burn: Burn): CctpMessage {
  const m = decodeMessage(hex);
  const same = (a: Uint8Array, b: Uint8Array) => toHex(a) === toHex(b);
  const checks: [string, boolean][] = [
    ["source chain", m.sourceDomain === burn.from.domain],
    ["destination chain", m.destinationDomain === burn.to.domain],
    ["token", same(m.burnToken, addressBytes(burn.from.usdc))],
    ["amount", m.amount === burn.amount],
    ["recipient", same(m.mintRecipient, burn.mintRecipient)],
    ["caller", same(m.destinationCaller, burn.destinationCaller)],
    ["hook", same(m.hookData, burn.hookData)],
    ["fee", m.feeExecuted <= burn.maxFee],
  ];
  const bad = checks.find(([, ok]) => !ok);
  if (bad) throw new BridgeError("MESSAGE_MISMATCH", `The message has a different ${bad[0]}.`);
  return m;
}
