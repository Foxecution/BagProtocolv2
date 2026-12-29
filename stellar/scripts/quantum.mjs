// Testnet trial: an account with only a post-quantum (ML-DSA-65) key buys a bag
// from the existing deployment. Reads app/public/deployment.json, changes nothing
// in it, and writes docs/quantum-trial.json. Keys are random and thrown away.
// Needs `stellar contract build` first.
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Address, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { BagClient, keypairSigner } from "../packages/sdk/dist/index.js";

const WASM = `${process.env.WASM_DIR ?? "target/wasm32v1-none/release"}/bag_quantum_account.wasm`;
const ONE = 10_000_000n;
const { networkPassphrase, rpcUrl, registry, composer, venue, tokens } = JSON.parse(await readFile("app/public/deployment.json", "utf8"));
const server = new rpc.Server(rpcUrl);
const bytes = (v) => nativeToScVal(v, { type: "bytes" });
const steps = [];

/** Records what a finished transaction really cost. */
async function record(label, hash) {
  const { feeCharged } = (await server.getTransaction(hash)).resultXdr;
  steps.push({ label, hash, feeXlm: Number(feeCharged) / 1e7 });
  console.log(`ok  ${label}  ${hash}  ${Number(feeCharged) / 1e7} XLM`);
}

const payer = Keypair.random();
await server.fundAddress(payer.publicKey());

async function submit(label, operation) {
  const tx = await server.prepareTransaction(
    new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase }).addOperation(operation).setTimeout(120).build(),
  );
  tx.sign(payer);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`${label}: not accepted (${sent.status})`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  await record(label, sent.hash);
  return scValToNative(done.returnValue);
}

const keys = ml_dsa65.keygen(new Uint8Array(randomBytes(32)));
const wasmHash = new Uint8Array(await submit("upload account code", Operation.uploadContractWasm({ wasm: await readFile(WASM) })));
const account = await submit("create quantum account", Operation.createCustomContract({
  address: new Address(payer.publicKey()), wasmHash, salt: new Uint8Array(randomBytes(32)), constructorArgs: [bytes(keys.publicKey)],
}));

const signWith = (secretKey) => ({
  address: account,
  feePayer: keypairSigner(payer),
  signPayload: async (payload) => bytes(ml_dsa65.sign(payload, secretKey)),
});
const owner = signWith(keys.secretKey);
const thief = signWith(ml_dsa65.keygen(new Uint8Array(randomBytes(32))).secretKey);

const usd = tokens[0].address;
const client = new BagClient({ rpcUrl, networkPassphrase, registry, composer, venues: [venue.address] });
await record("claim test dollars", (await client.claimFaucet(usd, owner)).hash);
const before = await client.balance(usd, account);
const quote = await client.quoteBag(0, usd, 100n * ONE);

let refused;
try {
  await client.buyBag(quote, thief);
} catch (error) {
  refused = String(error.message);
}
// The network reports a failed account check this way. The same quote succeeds below with the right key.
if (!/Auth, InvalidAction/.test(refused ?? "")) throw new Error(`Another key was not refused as expected: ${refused}`);
if ((await client.balance(usd, account)) !== before) throw new Error("The refused attempt moved money");
console.log("ok  another key is refused, balance unchanged");

const bought = await client.buyBag(quote, owner);
await record("buy bag: 100 tUSD", bought.hash);
if (before - (await client.balance(usd, account)) !== 100n * ONE) throw new Error("Wrong amount spent");
for (const [i, { token }] of quote.positions.entries()) {
  if ((await client.balance(token, account)) !== bought.value[i]) throw new Error(`Wrong balance of ${token}`);
}
console.log("ok  the quantum account holds the whole bag");

await writeFile("docs/quantum-trial.json", `${JSON.stringify({
  network: "testnet", ranAt: new Date().toISOString(), account, feePayer: payer.publicKey(), algorithm: "ML-DSA-65", steps,
  otherKeyRefusedWith: "Error(Auth, InvalidAction)",
}, null, 2)}\n`);
