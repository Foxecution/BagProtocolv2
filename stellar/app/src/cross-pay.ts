import { BagClient, BagError, formatUnits, orderFromBytes, orderToBytes, type ArrivalOrder, type BagQuote, type Signer } from "@bagprotocol/stellar";
import { nativeToScVal } from "@stellar/stellar-sdk";
import {
  CHAINS, IRIS, decodeMessage, evmBurnCalls, planBurn, readPayload, type Burn, type EvmCall,
} from "../../../packages/stellar-bridge/src/index";

/** Pays with USDC on another chain. No server is involved: the burn there carries the order. */

const { stellar, base, arbitrum } = CHAINS.testnet;
export const USDC = stellar.usdc;
export const SOURCES = {
  base: { chain: base, explorer: "https://sepolia.basescan.org", rpc: "https://sepolia.base.org" },
  arbitrum: { chain: arbitrum, explorer: "https://sepolia.arbiscan.io", rpc: "https://sepolia-rollup.arbitrum.io/rpc" },
};
export type Source = keyof typeof SOURCES;
const STORE = "bag.payments";
const TWO_HOURS = 7_200;
/** Most Circle may take for a fast transfer: 1%. */
const FEE_LIMIT_BPS = 100n;

interface Provider { request(call: { method: string; params?: unknown[] }): Promise<unknown> }
export interface Payment { source: Source; hash: string; bag: string; amount: string }
export interface Arrived { order: ArrivalOrder; message: string; attestation: string }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function provider(): Provider {
  const found = (window as { ethereum?: Provider }).ethereum;
  if (!found) throw new Error("Install a wallet for Base and Arbitrum, such as MetaMask, then reload this page.");
  return found;
}

/** Payments whose bag has not been collected yet, on this device. */
export function openPayments(): Payment[] {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "[]") as Payment[];
  } catch {
    return [];
  }
}
const save = (list: Payment[]) => localStorage.setItem(STORE, JSON.stringify(list));
export const closePayment = (hash: string) => save(openPayments().filter((p) => p.hash !== hash));

/** What is left of a payment in Stellar units after the highest fee we accept. */
export function leastArriving(amount: bigint): bigint {
  return (amount - feeLimit(amount)) * 10n;
}
const feeLimit = (amount: bigint) => (amount * FEE_LIMIT_BPS) / 10_000n;

/** Asks the wallet (`injected`, or the browser's default one) for an approval and a burn on the source chain. Resolves when the burn is mined. */
export async function payFrom(source: Source, client: BagClient, quote: BagQuote, bag: string, amount: bigint, owner: string, progress: (text: string) => void, injected?: Provider): Promise<string> {
  const { chain } = SOURCES[source];
  // A refund is paid in USDC, so the owner has to be able to hold it.
  await client.balance(USDC, owner).catch(() => {
    throw new Error("Add USDC (testnet) to your Stellar wallet first. It is needed in case of a refund.");
  });
  const order: ArrivalOrder = {
    owner, bagId: quote.bagId, tokenIn: USDC, minAmountIn: leastArriving(amount),
    routes: quote.positions.map(({ leg, token }) => leg ? { venue: leg.venue, path: leg.path, minOut: leg.minOut } : { venue: token, path: [], minOut: 0n }),
    deadline: Math.floor(Date.now() / 1000) + TWO_HOURS,
    nonce: crypto.getRandomValues(new Uint8Array(32)),
  };
  const burn: Burn = planBurn({
    from: chain, to: stellar, recipient: client.orderAddress(order), amount, maxFee: feeLimit(amount), speed: "fast", payload: orderToBytes(order),
  });

  const wallet = injected ?? provider();
  const [account] = (await wallet.request({ method: "eth_requestAccounts" })) as string[];
  if (!account) throw new Error("The wallet did not share an address.");
  await switchTo(wallet, source);
  const held = BigInt((await wallet.request({
    method: "eth_call", params: [{ to: chain.usdc, data: `0x70a08231${account.slice(2).padStart(64, "0")}` }, "latest"],
  })) as string);
  if (held < amount) throw new Error(`You have ${formatUnits(held * 10n)} test USDC on ${chain.name}. Get some at faucet.circle.com.`);

  const [approve, deposit] = evmBurnCalls(burn);
  progress(`Approve the USDC on ${chain.name} in your wallet…`);
  await mined(wallet, await send(wallet, account, approve));
  progress(`Confirm the payment on ${chain.name} in your wallet…`);
  const hash = await send(wallet, account, deposit);
  // Stored before it is mined: this hash is all that is needed to collect the bag.
  save([...openPayments(), { source, hash, bag, amount: formatUnits(amount * 10n) }]);
  progress(`Waiting for ${chain.name} to confirm the payment…`);
  try {
    await mined(wallet, hash);
  } catch (error) {
    if (error instanceof Reverted) closePayment(hash);
    throw error;
  }
  return hash;
}

/** One look at Circle's service. Null while the transfer is not signed yet. */
export async function findArrival(client: BagClient, { source, hash }: Pick<Payment, "source" | "hash">): Promise<Arrived | null> {
  const { chain } = SOURCES[source];
  const response = await fetch(`${IRIS.testnet}/v2/messages/${chain.domain}?transactionHash=${encodeURIComponent(hash)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Circle's service did not answer. Your payment is safe. Try again in a minute.");
  const { messages = [] } = (await response.json()) as { messages?: { status: string; message: string; attestation: string }[] };
  const signed = messages.find((m) => m.status === "complete");
  if (!signed) return null;
  const decoded = decodeMessage(signed.message);
  const order = orderFromBytes(readPayload(decoded, stellar));
  const expected = planBurn({ from: chain, to: stellar, recipient: client.orderAddress(order), amount: decoded.amount, maxFee: decoded.maxFee, payload: orderToBytes(order) });
  if (expected.hookData.join() !== decoded.hookData.join()) throw new Error("This payment does not belong to a BAG order.");
  return { order, message: signed.message, attestation: signed.attestation };
}

/** Brings the USDC to Stellar if nobody has yet, then buys the bag. Refunds the USDC instead when asked to, or after the deadline. */
export async function collect(client: BagClient, { order, message, attestation }: Arrived, signer: Signer, refund: boolean, progress: (text: string) => void): Promise<{ hash: string; received: bigint[] | null }> {
  const expired = Date.now() / 1000 >= order.deadline;
  if (refund && !expired && signer.address !== order.owner) throw new Error("Connect the Stellar wallet that ordered this bag to get the USDC back.");
  const target = client.orderAddress(order);
  const waiting = () => client.balance(order.tokenIn, target);
  if ((await waiting()) === 0n) {
    progress("Bring the USDC to Stellar: confirm in your Stellar wallet…");
    const bytes = (hex: string) => nativeToScVal(Uint8Array.from(hex.slice(2).match(/../g)!, (x) => parseInt(x, 16)), { type: "bytes" });
    try {
      await client.callOpen(stellar.forwarder, "mint_and_forward", [bytes(message), bytes(attestation)], signer);
    } catch (error) {
      // Anyone may deliver it, so someone else may have been first.
      if ((await waiting()) === 0n) {
        throw new Error("The USDC could not be delivered. If you already have this bag, remove the payment from the list.", { cause: error });
      }
    }
  }
  if (refund || expired) {
    progress("Confirm the refund in your Stellar wallet…");
    return { hash: (await client.refundOrder(order, signer)).hash, received: null };
  }
  progress("Buy the bag: confirm in your Stellar wallet…");
  try {
    const { hash, value } = await client.executeOrder(order, signer);
    return { hash, received: value };
  } catch (error) {
    if (!(error instanceof BagError) || !["SIMULATION_FAILED", "TRANSACTION_FAILED"].includes(error.code)) throw error;
    throw new Error("The purchase did not go through, most likely because the price moved past your limit. Your USDC is safe on Stellar: collect again later, or take a refund.", { cause: error });
  }
}

class Reverted extends Error {}

const send = async (wallet: Provider, from: string, call: EvmCall) =>
  (await wallet.request({ method: "eth_sendTransaction", params: [{ from, to: call.to, data: call.data }] })) as string;

async function mined(wallet: Provider, hash: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    const receipt = (await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status: string } | null;
    if (receipt) {
      if (BigInt(receipt.status) !== 1n) throw new Reverted("The transaction failed and no USDC was moved.");
      return;
    }
    await wait(2_000);
  }
  throw new Error("The transaction is not confirmed yet. Check it in your wallet before you try again.");
}

async function switchTo(wallet: Provider, source: Source): Promise<void> {
  const { chain, explorer, rpc } = SOURCES[source];
  const chainId = `0x${chain.chainId.toString(16)}`;
  try {
    await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    if ((error as { code?: number }).code !== 4902) throw new Error(`Switch your wallet to ${chain.name} and try again.`);
    await wallet.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId, chainName: chain.name, rpcUrls: [rpc], blockExplorerUrls: [explorer],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      }],
    });
  }
}
