import type { Burn } from "./cctp";
import { addressBytes, concat, fromHex, toHex, uint } from "./bytes";
import { BridgeError } from "./errors";

/** An unsigned EVM call. Any wallet can send it. */
export interface EvmCall {
  chainId: number;
  to: string;
  data: string;
}

// First four bytes of each signature's hash; the tests recompute them.
export const SELECTORS = {
  "approve(address,uint256)": "095ea7b3",
  "depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)": "8e0250ee",
  "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)": "779b432d",
  "receiveMessage(bytes,bytes)": "57ecfd28",
} as const;

const call = (sig: keyof typeof SELECTORS, ...words: Uint8Array[]) => toHex(concat(fromHex(SELECTORS[sig]), ...words));
const word = (v: bigint | number) => uint(v, 32);
const bytes = (b: Uint8Array) => concat(word(b.length), b, new Uint8Array((32 - (b.length % 32)) % 32));

/** Two calls: approve exactly this amount, then burn. No standing approval is left. */
export function evmBurnCalls(burn: Burn): [approve: EvmCall, burn: EvmCall] {
  const { from } = burn;
  if (from.kind !== "evm") throw new BridgeError("INVALID_INPUT", "The source is not an EVM chain.");
  const args = [
    word(burn.amount), word(burn.to.domain), burn.mintRecipient, addressBytes(from.usdc),
    burn.destinationCaller, word(burn.maxFee), word(burn.finality),
  ];
  const data = burn.hookData.length
    ? call("depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)", ...args, word(256), bytes(burn.hookData))
    : call("depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)", ...args);
  return [
    { chainId: from.chainId, to: from.usdc, data: call("approve(address,uint256)", addressBytes(from.tokenMessenger), word(burn.amount)) },
    { chainId: from.chainId, to: from.tokenMessenger, data },
  ];
}

export function evmMintCall(burn: Burn, message: string, attestation: string): EvmCall {
  if (burn.to.kind !== "evm") throw new BridgeError("INVALID_INPUT", "The destination is not an EVM chain.");
  const m = bytes(fromHex(message));
  const data = call("receiveMessage(bytes,bytes)", word(64), word(64 + m.length), m, bytes(fromHex(attestation)));
  return { chainId: burn.to.chainId, to: burn.to.messageTransmitter, data };
}
