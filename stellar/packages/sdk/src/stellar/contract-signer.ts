import { authorizeEntry, type xdr } from "@stellar/stellar-sdk";
import { BagError, type Signer } from "../types.js";

/**
 * An account that is itself a contract (C...), such as one with a post-quantum
 * key. It approves the purchase, and a normal account sends the transaction and
 * pays the network fee.
 */
export interface ContractSigner {
  address: string;
  /** Returns what the account's `__check_auth` expects for this 32-byte payload. */
  signPayload(payload: Uint8Array): Promise<xdr.ScVal>;
  feePayer: Signer;
}

export function isContractSigner(signer: Signer | ContractSigner): signer is ContractSigner {
  return "signPayload" in signer;
}

/** About five minutes, the lifetime of a quote. */
const SIGNATURE_LEDGERS = 60;

/** Signs the one authorization the purchase needs. Its calls must already be checked. */
export async function authorizeForContract(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  signer: ContractSigner,
  latestLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const [entry] = entries;
  // Anything else would be approved by the fee payer's signature on the transaction.
  if (entries.length !== 1 || entry!.credentials.type === "sorobanCredentialsSourceAccount") {
    throw new BagError("UNSAFE_AUTHORIZATION", "Refusing to sign: it does not ask this account alone.");
  }
  const sign = async (_: unknown, payload: Uint8Array) => ({
    address: signer.address,
    signatureScVal: await signer.signPayload(payload),
  });
  return [await authorizeEntry(entry!, sign, latestLedger + SIGNATURE_LEDGERS, networkPassphrase, signer.address)];
}
