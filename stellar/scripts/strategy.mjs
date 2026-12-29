// Deploys BAG Strategy next to an existing testnet deployment and proves it:
//   1. Seeds an XLM/tUSD pool on Soroswap, so XLM can buy bags.
//   2. Publishes three strategies that split XLM over bags and Blend's testnet pool.
//   3. A new account opens one with one signature, takes back half of the lending
//      arm, then closes everything, and the balances are checked at every step.
// Reads app/public/deployment.json, and adds to it and to DEPLOYMENT.md.
// Needs `stellar contract build` and `npm run deploy:testnet` first.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  Address, Asset, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { BagClient, StrategyClient, formatUnits, keypairSigner } from "../packages/sdk/dist/index.js";

const FILE = "app/public/deployment.json";
const WASM_DIR = process.env.WASM_DIR ?? "target/wasm32v1-none/release";
// From https://github.com/blend-capital/blend-utils/blob/main/testnet.contracts.json
const BLEND_POOL = process.env.BLEND_POOL ?? "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const ONE = 10_000_000n;
// A made-up price, like every pool in this demo: 1 XLM = 0.25 tUSD.
const POOL_XLM = 40_000n * ONE;
const POOL_USD = 10_000n * ONE;

const d = JSON.parse(await readFile(FILE, "utf8"));
const { networkPassphrase, rpcUrl, registry, composer, venue } = d;
const server = new rpc.Server(rpcUrl);
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const txs = [];
const note = (label, hash) => {
  txs.push({ label, hash });
  console.log(`ok  ${label}  ${hash}`);
};

async function submit(key, label, operation) {
  let tx = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation).setTimeout(120).build();
  if (operation.body.type === "invokeHostFunction") tx = await server.prepareTransaction(tx);
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`${label}: not accepted (${sent.status})`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  if (label) note(label, sent.hash);
  return done.returnValue ? scValToNative(done.returnValue) : undefined;
}

const xlm = Asset.native().contractId(networkPassphrase);
const usd = d.tokens[0].address;
const client = new BagClient({ rpcUrl, networkPassphrase, registry, composer, venues: [venue.address], hubs: [usd] });

const deployer = Keypair.random();
await server.fundAddress(deployer.publicKey());
if ((await client.quoteRoute(venue.address, [xlm, usd], ONE)) === null) {
  // Friendbot gives 10,000 test XLM per account and the faucet 1,000 tUSD per call.
  const helpers = Array.from({ length: Number(POOL_XLM / (9_900n * ONE)) + 1 }, () => Keypair.random());
  for (const h of helpers) {
    await server.fundAddress(h.publicKey());
    await submit(h, "", Operation.accountMerge({ destination: deployer.publicKey() }));
  }
  for (let have = 0n; have < POOL_USD; have += 1_000n * ONE) await client.claimFaucet(usd, keypairSigner(deployer));
  await submit(deployer, `pool XLM/tUSD on ${venue.name}`, new Contract(venue.address).call("add_liquidity",
    addr(xlm), addr(usd), i128(POOL_XLM), i128(POOL_USD), i128(0n), i128(0n), addr(deployer.publicKey()),
    nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 600), { type: "u64" })));
}

const wasm = await readFile(`${WASM_DIR}/bag_strategy.wasm`);
const wasmHash = new Uint8Array(await submit(deployer, "upload bag_strategy", Operation.uploadContractWasm({ wasm })));
const address = await submit(deployer, "create strategy contract", Operation.createCustomContract({
  address: new Address(deployer.publicKey()), wasmHash, salt: new Uint8Array(randomBytes(32)),
  constructorArgs: [addr(registry), xdr.ScVal.scvVec([addr(BLEND_POOL)])],
}));

// From here on everything goes through the public SDK, as an integrator would.
const strategies = new StrategyClient(client, address);
const lend = (weightBps) => ({ kind: "lend", pool: BLEND_POOL, weightBps });
const bag = (bagId, weightBps) => ({ kind: "bag", bagId, weightBps });
for (const [name, arms] of [
  ["Steady", [lend(7_000), bag(0, 3_000)]],
  ["Growth", [bag(0, 6_000), lend(4_000)]],
  ["Octopus", [bag(0, 4_000), bag(1, 3_000), lend(3_000)]],
]) {
  const { hash } = await strategies.create(name, xlm, arms, keypairSigner(deployer));
  note(`create strategy: ${name}`, hash);
}
const id = (await strategies.count()) - 1;

const user = Keypair.random();
const signer = keypairSigner(user);
await server.fundAddress(user.publicKey());
const show = (v) => (v === null ? "unknown" : formatUnits(v));
const check = (ok, message) => { if (!ok) throw new Error(message); };

const opened = await strategies.open(await strategies.quoteOpen(id, 100n * ONE), signer);
note("open: 100 XLM into Octopus, one signature", opened.hash);
let p = await strategies.position(user.publicKey(), id);
console.log(`worth ${show(p.value)} XLM, profit ${show(p.profit)}`);
check(p.deposited === 100n * ONE && p.arms.every((a) => !a.moved) && p.value > 97n * ONE, "Wrong position after opening");
const held = new Map();
for (const { token, amount } of p.arms.slice(0, 2).flatMap((a) => a.assets)) held.set(token, (held.get(token) ?? 0n) + amount);
for (const [token, amount] of held) check(amount === (await client.balance(token, user.publicKey())), `Wrong balance of ${token}`);

const half = await strategies.quoteClose(user.publicKey(), id, [0, 0, 5_000]);
const partial = await strategies.close(half, signer);
note("close: half of the lending arm", partial.hash);
// Blend rounds to whole bTokens, so allow a few stroops.
check(partial.value === half.expectedOut && partial.value >= 15n * ONE - 10n, `Wrong amount from the lending arm: ${partial.value}`);

const rest = await strategies.quoteClose(user.publicKey(), id);
const closed = await strategies.close(rest, signer);
note("close: everything, one signature", closed.hash);
check(closed.value >= rest.minOut, "Less than the quoted minimum");
p = await strategies.position(user.publicKey(), id);
check(p.value === 0n && p.withdrawn === partial.value + closed.value, "The position is not empty");
for (const token of held.keys()) check((await client.balance(token, user.publicKey())) === 0n, `${token} was left behind`);
console.log(`Put in 100 XLM, got back ${show(p.withdrawn)}. Result ${show(p.profit)} XLM, mostly swap fees.`);

const pools = [{ name: "Blend", address: BLEND_POOL }];
await writeFile(FILE, `${JSON.stringify({ ...d, strategies: { address, base: { symbol: "XLM", name: "Stellar Lumens", address: xlm }, pools }, transactions: [...d.transactions, ...txs] }, null, 2)}\n`);
const link = (kind, value) => `[\`${value}\`](https://stellar.expert/explorer/testnet/${kind}/${value})`;
await appendFile("DEPLOYMENT.md", `
## Strategy

Added by \`scripts/strategy.mjs\`. Splits one payment over bags and lending, and brings it back.

| Contract | Address |
| --- | --- |
| Strategy | ${link("contract", address)} |
| Lending pool: Blend \`TestnetV2\` (not ours) | ${link("contract", BLEND_POOL)} |

| Transaction | Hash |
| --- | --- |
${txs.map((t) => `| ${t.label} | ${link("tx", t.hash)} |`).join("\n")}
`);
console.log(`Strategy ${address}, added to ${FILE} and DEPLOYMENT.md`);
