// Deploys BAG to Stellar testnet, seeds demo pools, publishes two bags and buys
// one through the SDK. Writes app/public/deployment.json and DEPLOYMENT.md.
// Needs `stellar contract build` first. Optional: DEPLOYER_SECRET=S...
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  Address, BASE_FEE, Contract, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { BagClient, formatUnits, keypairSigner } from "../packages/sdk/dist/index.js";

const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const WASM_DIR = process.env.WASM_DIR ?? "target/wasm32v1-none/release";
// From https://github.com/soroswap/core/blob/main/public/testnet.contracts.json
const SOROSWAP_ROUTER = process.env.SOROSWAP_ROUTER ?? "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
const VENUE_DELAY = 86_400;
const ONE = 10_000_000n;
// Demo prices only. These pools do not track any real market.
const TOKENS = [
  { symbol: "tUSD", name: "Test Dollar", faucet: 1_000n * ONE },
  { symbol: "tAAPL", name: "Test Apple share", price: 250n },
  { symbol: "tNVDA", name: "Test Nvidia share", price: 200n },
  { symbol: "tGOLD", name: "Test Gold ounce", price: 4_000n },
];
const POOL_USD = 1_000_000n * ONE;

const server = new rpc.Server(RPC_URL);
const networkPassphrase = Networks.TESTNET;
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const u64 = (v) => nativeToScVal(BigInt(v), { type: "u64" });
const str = (v) => nativeToScVal(v, { type: "string" });
const inAnHour = () => Math.floor(Date.now() / 1000) + 3_600;
const txs = [];

const deployer = process.env.DEPLOYER_SECRET ? Keypair.fromSecret(process.env.DEPLOYER_SECRET) : Keypair.random();
const admin = deployer.publicKey();

async function submit(label, operation) {
  const tx = new TransactionBuilder(await server.getAccount(admin), { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation).setTimeout(300).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(deployer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING") throw new Error(`${label}: not accepted (${sent.status}) ${JSON.stringify(sent.errorResult ?? "")}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  txs.push({ label, hash: sent.hash });
  console.log(`ok  ${label}  ${sent.hash}`);
  return done.returnValue ? scValToNative(done.returnValue) : undefined;
}
const invoke = (label, contract, method, ...args) => submit(label, new Contract(contract).call(method, ...args));

async function upload(name) {
  const wasm = await readFile(`${WASM_DIR}/${name}.wasm`);
  const hash = await submit(`upload ${name}`, Operation.uploadContractWasm({ wasm }));
  return new Uint8Array(hash);
}
const create = (label, wasmHash, constructorArgs) =>
  submit(`create ${label}`, Operation.createCustomContract({
    address: new Address(admin), wasmHash, salt: new Uint8Array(randomBytes(32)), constructorArgs,
  }));

async function seedPools(venue, tokens) {
  const [usd, ...rest] = tokens;
  for (const t of rest) {
    // Testnet sometimes fails a single transaction whose simulation passed. Retry it before giving up on the venue.
    for (let attempt = 1; ; attempt++) {
      try {
        await invoke(`pool tUSD/${t.symbol}`, venue, "add_liquidity",
          addr(usd.address), addr(t.address), i128(POOL_USD), i128(POOL_USD / t.price), i128(0n), i128(0n), addr(admin), u64(inAnHour()));
        break;
      } catch (error) {
        console.warn(`pool tUSD/${t.symbol}, attempt ${attempt}: ${String(error).slice(0, 300)}`);
        if (attempt === 3) throw error;
      }
    }
  }
}

console.log(`Deployer ${admin}`);
await server.fundAddress(admin).catch(async (error) => {
  await server.getAccount(admin).catch(() => { throw error; }); // already funded is fine
});

const tokenWasm = await upload("bag_demo_token");
const composerWasm = await upload("bag_composer");
const registryWasm = await upload("bag_registry");

const tokens = [];
for (const t of TOKENS) {
  const address = await create(t.symbol, tokenWasm, [addr(admin), str(t.name), str(t.symbol), i128(t.faucet ?? 0n)]);
  tokens.push({ ...t, address });
}
// Twice what the pools need, so a fallback venue can be seeded too.
await invoke("mint tUSD", tokens[0].address, "mint", addr(admin), i128(POOL_USD * 6n));
for (const t of tokens.slice(1)) {
  await invoke(`mint ${t.symbol}`, t.address, "mint", addr(admin), i128((POOL_USD / t.price) * 2n));
}

let venue = { name: "Soroswap", address: SOROSWAP_ROUTER };
try {
  await seedPools(venue.address, tokens);
} catch (error) {
  console.warn(`Soroswap testnet router unavailable, using the demo AMM instead: ${String(error).slice(0, 300)}`);
  venue = { name: "Demo AMM", address: await create("demo AMM", await upload("bag_demo_amm"), []) };
  await seedPools(venue.address, tokens);
}

const composer = await create("composer", composerWasm, [addr(admin), xdr.ScVal.scvVec([addr(venue.address)]), u64(VENUE_DELAY)]);
const registry = await create("registry", registryWasm, [addr(composer)]);

// From here on everything goes through the public SDK, as an integrator would.
const usd = tokens[0].address;
const by = Object.fromEntries(tokens.map((t) => [t.symbol, t.address]));
const client = new BagClient({ rpcUrl: RPC_URL, networkPassphrase, registry, composer, venues: [venue.address], hubs: [usd] });
const step = (label, result) => {
  txs.push({ label, hash: result.hash });
  console.log(`ok  ${label}  ${result.hash}`);
  return result.value;
};
step("create_bag: Tech & Gold", await client.createBag("Tech & Gold", [
  { token: by.tAAPL, weightBps: 4_000 }, { token: by.tNVDA, weightBps: 4_000 }, { token: by.tGOLD, weightBps: 2_000 },
], keypairSigner(deployer)));
step("create_bag: Half Cash", await client.createBag("Half Cash", [
  { token: usd, weightBps: 5_000 }, { token: by.tAAPL, weightBps: 2_500 }, { token: by.tNVDA, weightBps: 2_500 },
], keypairSigner(deployer)));

const buyer = Keypair.random();
await server.fundAddress(buyer.publicKey());
step("faucet: 1,000 tUSD", await client.claimFaucet(usd, keypairSigner(buyer)));
const quote = await client.quoteBag(0, usd, 100n * ONE);
const received = step("buy_bag: 100 tUSD into Tech & Gold", await client.buyBag(quote, keypairSigner(buyer)));
for (const [i, p] of quote.positions.entries()) {
  const held = await client.balance(p.token, buyer.publicKey());
  if (held !== received[i] || held < p.leg.minOut) throw new Error(`Balance check failed for ${p.token}`);
}
if ((await client.balance(usd, buyer.publicKey())) !== 900n * ONE) throw new Error("Wrong tUSD balance after purchase");
console.log(`Bought ${quote.positions.map((p, i) => `${formatUnits(received[i])} ${tokens.find((t) => t.address === p.token).symbol}`).join(", ")}`);

const deployment = {
  network: "testnet", rpcUrl: RPC_URL, networkPassphrase, registry, composer, venue,
  tokens: tokens.map(({ symbol, name, address, faucet }) => ({ symbol, name, address, faucet: Boolean(faucet) })),
  deployedAt: new Date().toISOString(), transactions: txs,
};
await writeFile("app/public/deployment.json", `${JSON.stringify(deployment, null, 2)}\n`);
const link = (kind, value) => `[\`${value}\`](https://stellar.expert/explorer/testnet/${kind}/${value})`;
await writeFile("DEPLOYMENT.md", `# Testnet deployment

Generated by \`scripts/deploy.mjs\` on ${deployment.deployedAt}.

| Contract | Address |
| --- | --- |
| Registry | ${link("contract", registry)} |
| Composer | ${link("contract", composer)} |
| Venue: ${venue.name} | ${link("contract", venue.address)} |
${tokens.map((t) => `| ${t.symbol} (no value) | ${link("contract", t.address)} |`).join("\n")}

| Transaction | Hash |
| --- | --- |
${txs.map((t) => `| ${t.label} | ${link("tx", t.hash)} |`).join("\n")}
`);
console.log("Wrote app/public/deployment.json and DEPLOYMENT.md");
