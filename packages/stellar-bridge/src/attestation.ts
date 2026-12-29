import type { Network } from "./chains";
import { assertMatches, type Burn, type CctpMessage } from "./cctp";
import { BridgeError } from "./errors";

export const IRIS: Record<Network, string> = {
  mainnet: "https://iris-api.circle.com",
  testnet: "https://iris-api-sandbox.circle.com",
};

export interface Attested {
  message: string;
  attestation: string;
  decoded: CctpMessage;
}

/**
 * One check, not a loop: the caller decides when to look again, so a closed
 * tab loses nothing. Returns null while Circle has not signed yet.
 */
export async function fetchAttestation(network: Network, burn: Burn, burnTxHash: string, fetcher: typeof fetch = fetch): Promise<Attested | null> {
  const url = `${IRIS[network]}/v2/messages/${burn.from.domain}?transactionHash=${encodeURIComponent(burnTxHash)}`;
  const res = await fetcher(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new BridgeError("ATTESTATION", `Circle answered ${res.status}. The USDC is safe; try again later.`);
  const { messages = [] } = (await res.json()) as { messages?: { status: string; message: string; attestation: string }[] };
  const ready = messages.filter((m) => m.status === "complete");
  if (ready.length === 0) return null;
  let mismatch: unknown;
  for (const { message, attestation } of ready) {
    try {
      return { message, attestation, decoded: assertMatches(message, burn) };
    } catch (error) {
      mismatch = error;
    }
  }
  throw mismatch;
}
