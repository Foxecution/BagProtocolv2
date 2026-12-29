import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Burn } from "./cctp";
import { fromHex } from "./bytes";
import { BridgeError } from "./errors";

/** USDC has 7 decimals on Stellar and 6 in CCTP. */
export const toStellarUnits = (amount: bigint): bigint => amount * BigInt(10);

const addr = (v: string) => new Address(v).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const bytes = (v: Uint8Array) => nativeToScVal(v, { type: "bytes" });

/**
 * Two operations for two transactions, because Stellar allows one contract
 * call per transaction. The allowance is exact and expires on its own.
 */
export function stellarBurnOps(burn: Burn, sender: string, allowanceExpiresAtLedger: number): [approve: xdr.Operation, burn: xdr.Operation] {
  const { from } = burn;
  if (from.kind !== "stellar") throw new BridgeError("INVALID_INPUT", "The source is not Stellar.");
  const amount = i128(toStellarUnits(burn.amount));
  const args = [
    addr(sender), amount, u32(burn.to.domain), bytes(burn.mintRecipient), addr(from.usdc),
    bytes(burn.destinationCaller), i128(toStellarUnits(burn.maxFee)), u32(burn.finality),
  ];
  return [
    new Contract(from.usdc).call("approve", addr(sender), addr(from.tokenMessenger), amount, u32(allowanceExpiresAtLedger)),
    burn.hookData.length
      ? new Contract(from.tokenMessenger).call("deposit_for_burn_with_hook", ...args, bytes(burn.hookData))
      : new Contract(from.tokenMessenger).call("deposit_for_burn", ...args),
  ];
}

export function stellarMintOp(burn: Burn, message: string, attestation: string): xdr.Operation {
  if (burn.to.kind !== "stellar") throw new BridgeError("INVALID_INPUT", "The destination is not Stellar.");
  return new Contract(burn.to.forwarder).call("mint_and_forward", bytes(fromHex(message)), bytes(fromHex(attestation)));
}

/** A G… account needs a USDC trustline before the burn, or the mint fails on arrival. */
export function assertCanReceive(recipient: string, hasTrustline: boolean): void {
  if (recipient.startsWith("G") && !hasTrustline) {
    throw new BridgeError("RECIPIENT_NOT_READY", "This Stellar account has to add USDC before it can receive a transfer.");
  }
}
