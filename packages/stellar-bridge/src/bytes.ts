import { StrKey } from "@stellar/stellar-sdk";
import { BridgeError } from "./errors";

export const toHex = (b: Uint8Array): string => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) throw new BridgeError("INVALID_INPUT", "Invalid hex.");
  return Uint8Array.from(clean.match(/../g) ?? [], (x) => parseInt(x, 16));
}

export function uint(value: bigint | number, size: number): Uint8Array {
  let v = BigInt(value);
  if (v < BigInt(0) || v >= BigInt(1) << BigInt(size * 8)) throw new BridgeError("INVALID_INPUT", `Value does not fit in ${size} bytes.`);
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--, v >>= BigInt(8)) out[i] = Number(v & BigInt(255));
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

export const readUint = (b: Uint8Array): bigint => b.reduce((n, x) => (n << BigInt(8)) | BigInt(x), BigInt(0));

/** CCTP carries every address as 32 bytes. */
export function addressBytes(address: string): Uint8Array {
  if (/^0x[0-9a-f]{40}$/i.test(address)) return concat(new Uint8Array(12), fromHex(address));
  if (StrKey.isValidContract(address)) return Uint8Array.from(StrKey.decodeContract(address));
  if (StrKey.isValidEd25519PublicKey(address)) return Uint8Array.from(StrKey.decodeEd25519PublicKey(address));
  throw new BridgeError("INVALID_INPUT", `Not a supported address: ${address}`);
}
