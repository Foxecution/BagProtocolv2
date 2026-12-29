import { getNetwork, isConnected, requestAccess, signTransaction } from "@stellar/varial-sdk";
import type { Signer } from "@bagprotocol/stellar";

/** Connects the Varial browser extension (formerly Freighter). */
export async function connectWallet(networkPassphrase: string): Promise<Signer> {
  if (!(await isConnected()).isConnected) {
    throw new Error("Install the Varial wallet extension (formerly Freighter), then reload this page.");
  }
  const access = await requestAccess();
  if (access.error || !access.address) throw new Error("The wallet did not share an address.");
  await requireNetwork(networkPassphrase);
  const { address } = access;
  return {
    address,
    async signTransaction(xdr, passphrase) {
      await requireNetwork(passphrase);
      const signed = await signTransaction(xdr, { networkPassphrase: passphrase, address });
      if (signed.error || !signed.signedTxXdr) throw new Error("You declined the transaction in your wallet.");
      return signed.signedTxXdr;
    },
  };
}

async function requireNetwork(passphrase: string): Promise<void> {
  const network = await getNetwork();
  if (network.networkPassphrase !== passphrase) throw new Error("Switch your wallet to Testnet and try again.");
}
