// Deploys BAG Arrival next to an existing testnet deployment and proves it:
//   1. A payer sends tUSD to an order's address, where no contract exists yet.
//   2. An unrelated account executes the order, and the bag reaches the owner.
//   3. Circle's own test USDC sent to such an address can be refunded.
// Reads app/public/deployment.json, and adds Arrival to it and to DEPLOYMENT.md.
// Needs `stellar contract build` and `npm run deploy:testnet` first.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  Address, Asset, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { BagClient, arrivalAddress, keypairSigner, orderToScVal } from "../packages/sdk/dist/index.js";

const FILE = "app/public/deployment.json";
const WASM_DIR = process.env.WASM_DIR ?? "target/wasm32v1-none/release";
const ONE = 10_000_000n;
const d = JSON.parse(await readFile(FILE, "utf8"));
const { networkPassphrase, rpcUrl, registry, composer, venue } = d;
const server = new rpc.Server(rpcUrl);
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const txs = [];

async function submit(key, label, ...operations) {
  const builder = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase }).setTimeout(120);
  operations.forEach((op) => builder.addOperation(op));
  let tx = builder.build();
  if (operations[0].body.type === "invokeHostFunction") tx = await server.prepareTransaction(tx);
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`${label}: not accepted (${sent.status})`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  txs.push({ label, hash: sent.hash });
  console.log(`ok  ${label}  ${sent.hash}`);
  return done.returnValue ? scValToNative(done.returnValue) : undefined;
}
async function read(contract, method, ...args) {
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase })
    .addOperation(new Contract(contract).call(method, ...args)).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(`${method}: ${sim.error}`);
  return scValToNative(sim.result.retval);
}

const [payer, stranger, owner] = [Keypair.random(), Keypair.random(), Keypair.random()];
await Promise.all([payer, stranger, owner].map((k) => server.fundAddress(k.publicKey())));

const upload = async (name) =>
  new Uint8Array(await submit(payer, `upload ${name}`, Operation.uploadContractWasm({ wasm: await readFile(`${WASM_DIR}/${name}.wasm`) })));
const vaultWasm = await upload("bag_arrival_vault");
const arrivalWasm = await upload("bag_arrival");
const arrival = await submit(payer, "create arrival", Operation.createCustomContract({
  address: new Address(payer.publicKey()), wasmHash: arrivalWasm, salt: new Uint8Array(randomBytes(32)),
  constructorArgs: [addr(registry), nativeToScVal(vaultWasm, { type: "bytes" })],
}));

const usd = d.tokens[0].address;
const client = new BagClient({ rpcUrl, networkPassphrase, registry, composer, venues: [venue.address], hubs: [] });
await client.claimFaucet(usd, keypairSigner(payer));
const quote = await client.quoteBag(0, usd, 100n * ONE);
const order = {
  owner: owner.publicKey(), bagId: 0, tokenIn: usd, minAmountIn: 100n * ONE,
  routes: quote.positions.map(({ leg }) => ({ venue: leg.venue, path: leg.path, minOut: leg.minOut })),
  deadline: Math.floor(Date.now() / 1000) + 3_600, nonce: new Uint8Array(randomBytes(32)),
};
const target = arrivalAddress(arrival, order, networkPassphrase);
if (target !== (await read(arrival, "address_of", orderToScVal(order)))) throw new Error("The SDK and the contract disagree on the address");

// Only transfers the 100 tUSD. The payer's signature covers nothing else.
await submit(payer, "send 100 tUSD to the order's address", new Contract(usd).call("transfer", addr(payer.publicKey()), addr(target), i128(100n * ONE)));

let pools;
if (venue.name === "Soroswap") {
  const factory = await read(venue.address, "get_factory");
  pools = await Promise.all(order.routes.map((r) => read(factory, "get_pair", addr(r.path[0]), addr(r.path[1]))));
} else {
  pools = order.routes.map(() => venue.address);
}
const received = await submit(stranger, "execute, by an unrelated account",
  new Contract(arrival).call("execute", orderToScVal(order), xdr.ScVal.scvVec(pools.map(addr))));
for (const [i, r] of order.routes.entries()) {
  const held = await client.balance(r.path.at(-1), owner.publicKey());
  if (held !== received[i] || held < r.minOut) throw new Error(`Wrong balance of ${r.path.at(-1)}`);
}
if ((await client.balance(usd, target)) !== 0n) throw new Error("Money was left behind");
console.log("The owner holds the whole bag and signed nothing");

const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const usdcId = usdc.contractId(networkPassphrase);
await submit(owner, "buy 1 test USDC", Operation.changeTrust({ asset: usdc }),
  Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "5000", destination: owner.publicKey(), destAsset: usdc, destAmount: "1" }));
const cancelled = { ...order, tokenIn: usdcId, nonce: new Uint8Array(randomBytes(32)) };
await submit(owner, "send 1 USDC to a new order's address",
  new Contract(usdcId).call("transfer", addr(owner.publicKey()), addr(arrivalAddress(arrival, cancelled, networkPassphrase)), i128(ONE)));
await submit(owner, "refund", new Contract(arrival).call("refund", orderToScVal(cancelled), addr(usdcId)));
if ((await client.balance(usdcId, owner.publicKey())) !== ONE) throw new Error("The refund is not complete");

await writeFile(FILE, `${JSON.stringify({ ...d, arrival, transactions: [...d.transactions, ...txs] }, null, 2)}\n`);
const link = (kind, value) => `[\`${value}\`](https://stellar.expert/explorer/testnet/${kind}/${value})`;
await appendFile("DEPLOYMENT.md", `
## Arrival

Added by \`scripts/arrival.mjs\`. Buys a bag with money that arrives from another chain.

| Contract | Address |
| --- | --- |
| Arrival | ${link("contract", arrival)} |

| Transaction | Hash |
| --- | --- |
${txs.map((t) => `| ${t.label} | ${link("tx", t.hash)} |`).join("\n")}
`);
console.log(`Arrival ${arrival}, added to ${FILE} and DEPLOYMENT.md`);
