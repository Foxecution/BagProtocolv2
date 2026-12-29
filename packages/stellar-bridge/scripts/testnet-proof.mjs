/**
 * Moves test USDC from Stellar testnet to Base Sepolia, with no pre-funded wallet:
 *   1. Friendbot funds a new account.
 *   2. The account buys 1 test USDC with XLM on Stellar's own exchange.
 *   3. It burns the USDC for an address on Base Sepolia.
 *   4. Circle signs the burn, and we check the signed message is ours.
 *   5. Base's contract accepts the mint in a read-only call. Nothing is sent there,
 *      because that would need Base Sepolia ETH.
 * Costs nothing. Testnet only. Set BASE_RECIPIENT to choose the receiving address.
 */
import { Asset, BASE_FEE, Horizon, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { CHAINS, assertCanReceive, evmMintCall, fetchAttestation, planBurn, readPayload, stellarBurnOps } from "../src/index.ts";

const { stellar, base } = CHAINS.testnet;
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const usdc = new Asset("USDC", ISSUER);
const recipient = process.env.BASE_RECIPIENT ?? "0x000000000000000000000000000000000000dEaD";
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const soroban = new rpc.Server("https://soroban-testnet.stellar.org");
const key = Keypair.random();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const funded = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`);
if (!funded.ok) throw new Error(`Friendbot: ${funded.status}`);
console.log("account", key.publicKey());

const builder = async () =>
  new TransactionBuilder(await soroban.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase: stellar.passphrase }).setTimeout(120);

const swap = (await builder())
  .addOperation(Operation.changeTrust({ asset: usdc }))
  .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "5000", destination: key.publicKey(), destAsset: usdc, destAmount: "1" }))
  .build();
swap.sign(key);
console.log("bought 1 USDC", (await horizon.submitTransaction(swap)).hash);
assertCanReceive(key.publicKey(), true);

const burn = planBurn({ from: stellar, to: base, recipient, amount: 1_000_000n, maxFee: 0n, payload: new TextEncoder().encode("BAG") });
const expires = (await soroban.getLatestLedger()).sequence + 100;
let burnHash;
for (const [name, op] of ["approve", "burn"].map((n, i) => [n, stellarBurnOps(burn, key.publicKey(), expires)[i]])) {
  const tx = await soroban.prepareTransaction((await builder()).addOperation(op).build());
  tx.sign(key);
  const sent = await soroban.sendTransaction(tx);
  const done = await soroban.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`${name} ${done.status}: ${sent.hash}`);
  console.log(name, sent.hash);
  burnHash = sent.hash;
}

let attested = null;
for (let i = 0; i < 40 && !attested; i++) {
  await sleep(5_000);
  attested = await fetchAttestation("testnet", burn, burnHash);
}
if (!attested) throw new Error(`No attestation yet for ${burnHash}`);
if (new TextDecoder().decode(readPayload(attested.decoded, base)) !== "BAG") throw new Error("The payload was lost");
console.log("attested", attested.decoded.amount, "fee", attested.decoded.feeExecuted);

const call = evmMintCall(burn, attested.message, attested.attestation);
const res = await fetch("https://sepolia.base.org", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: call.to, data: call.data }, "latest"] }),
});
const { result, error } = await res.json();
if (error || BigInt(result) !== 1n) throw new Error(`Base refused the mint: ${JSON.stringify(error ?? result)}`);
console.log("Base Sepolia accepts the mint of", attested.decoded.amount, "to", recipient);
