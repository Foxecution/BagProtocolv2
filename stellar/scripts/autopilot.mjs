// Deploys BAG Autopilot next to an existing testnet deployment and proves it with a
// new account whose money never leaves its wallet between runs:
//   1. Buying by time: one signature, then the keeper buys. A second run is refused.
//   2. Buying by price: refused at today's price, done once the market fell.
//   3. Rebalancing: refused on target, done after one asset grew too heavy.
// Reads app/public/deployment.json, and adds to it and to DEPLOYMENT.md.
// Needs `stellar contract build` and `npm run deploy:testnet` first.
//   KEEPER_SECRET  the bot's key; a new one is made without it, and then only this script can run plans
//   SIGN_SECONDS   how long the owner's wallet stays open before signing, 20 by default
//   REUSE=1        tries the contracts in deployment.json again instead of deploying
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { Address, BASE_FEE, Keypair, Operation, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import {
  AutopilotClient, BagClient, defaultRebalanceTerms, formatUnits, keypairSigner, nextRunAt,
} from "../packages/sdk/dist/index.js";

const FILE = "app/public/deployment.json";
const WASM_DIR = process.env.WASM_DIR ?? "target/wasm32v1-none/release";
const ONE = 10_000_000n;
const HOUR = 3_600;

const d = JSON.parse(await readFile(FILE, "utf8"));
const { networkPassphrase, rpcUrl, registry, composer, venue } = d;
if (networkPassphrase !== "Test SDF Network ; September 2015") throw new Error("This script only runs on testnet.");
const server = new rpc.Server(rpcUrl);
const addr = (a) => new Address(a).toScVal();
const txs = [];
const note = (label, hash) => {
  txs.push({ label, hash });
  console.log(`ok  ${label}  ${hash}`);
};
const check = (ok, message) => { if (!ok) throw new Error(message); };

async function submit(key, label, operation) {
  let tx = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation).setTimeout(120).build();
  tx = await server.prepareTransaction(tx);
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`${label}: not accepted (${sent.status})`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  note(label, sent.hash);
  return done.returnValue ? scValToNative(done.returnValue) : undefined;
}

const usd = d.tokens[0].address;
const symbol = (token) => d.tokens.find((t) => t.address === token)?.symbol ?? token;
const client = new BagClient({ rpcUrl, networkPassphrase, registry, composer, venues: [venue.address], hubs: [usd] });

const deployer = Keypair.random();
const user = Keypair.random();
const keeper = process.env.KEEPER_SECRET ? Keypair.fromSecret(process.env.KEEPER_SECRET) : Keypair.random();
for (const k of [deployer, user, keeper]) {
  if (!(await server.getAccount(k.publicKey()).catch(() => null))) await server.fundAddress(k.publicKey());
}
const [market, instant, bot] = [deployer, user, keeper].map(keypairSigner);
// A person reads before signing, and several ledgers close meanwhile. A signature must survive that.
const pause = Number(process.env.SIGN_SECONDS ?? 20) * 1_000;
const owner = {
  ...instant,
  signTransaction: async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, pause));
    return instant.signTransaction(...args);
  },
};

let { address, oracle } = d.autopilot ?? {};
if (!process.env.REUSE) {
  const deploy = async (name, constructorArgs) => {
    const wasm = await readFile(`${WASM_DIR}/${name}.wasm`);
    const wasmHash = new Uint8Array(await submit(deployer, `upload ${name}`, Operation.uploadContractWasm({ wasm })));
    return submit(deployer, `create ${name}`, Operation.createCustomContract({
      address: new Address(deployer.publicKey()), wasmHash, salt: new Uint8Array(randomBytes(32)), constructorArgs,
    }));
  };
  address = await deploy("bag_autopilot", [addr(registry)]);
  oracle ??= await deploy("bag_demo_oracle", [addr(venue.address), addr(usd)]);
}
console.log({ address, oracle, keeper: keeper.publicKey() });

// From here on everything goes through the public SDK, as an integrator would.
const pilot = new AutopilotClient(client, address);
const bag = await client.getBag(0);
const run = async (id) => {
  const plan = await pilot.get(id);
  try {
    return (await (plan.kind === "dca" ? pilot.buy(id, bot) : pilot.rebalance(id, bot))).hash;
  } catch (error) {
    const why = pilot.refusal(error);
    if (!why) throw error;
    return why;
  }
};
const swap = async (signer, label, from, to, amountIn) => {
  const leg = await client.quoteSwap({ tokenIn: from, tokenOut: to, amountIn }, { slippageBps: 300, maxPriceImpactBps: 10_000 });
  const { hash, value } = await client.compose([leg], signer);
  note(label, hash);
  return value[0];
};
const holdings = () => Promise.all(bag.assets.map((a) => client.balance(a.token, user.publicKey())));

for (const who of [owner, market]) await client.claimFaucet(usd, who);
const plan = { bagId: 0, tokenIn: usd, amount: 50n * ONE, runs: 3, period: HOUR, keeper: keeper.publicKey() };
const week = Math.floor(Date.now() / 1000) + 7 * 24 * HOUR;

const timed = await pilot.createDca(await pilot.prepareDca({ ...plan, expiresAt: week }), owner);
note(`plan: 50 tUSD into ${bag.name} every hour, 3 times, one signature`, timed.hash);
check((await client.balance(usd, user.publicKey())) === 1_000n * ONE, "Creating a plan moved money");
const bought = await run(timed.value);
check(bought.length === 64, `The purchase was refused: ${bought}`);
note("run: the keeper makes the first purchase", bought);
check((await client.balance(usd, user.publicKey())) === 950n * ONE, "Wrong amount spent");
check((await holdings()).every((h) => h > 0n), "An asset is missing");
const again = await run(timed.value);
check(again === "TooEarly", `Expected TooEarly, got ${again}`);
console.log(`refused as it should: ${again}. Next run ${new Date(nextRunAt(await pilot.get(timed.value)) * 1000).toISOString()}`);

// The market rises before the owner signs, and falls back afterwards.
for (let i = 0; i < 9; i++) await client.claimFaucet(usd, market);
const share = (9_900n * ONE) / BigInt(bag.assets.length);
const lots = [];
for (const { token } of bag.assets) lots.push([token, await swap(market, `market: buys ${symbol(token)}`, usd, token, share)]);
const priced = await pilot.createDca(await pilot.prepareDca({ ...plan, runs: 1, expiresAt: week, dropBps: 50 }), owner);
note("plan: 50 tUSD once the bag is 0.5% cheaper than today", priced.hash);
const waits = await run(priced.value);
check(waits === "PriceNotReached", `Expected PriceNotReached, got ${waits}`);
console.log(`refused as it should: ${waits}`);
for (const [token, amount] of lots) await swap(market, `market: sells ${symbol(token)}`, token, usd, amount);
const cheap = await run(priced.value);
check(cheap.length === 64, `The purchase was refused: ${cheap}`);
note("run: the keeper buys at the lower price", cheap);

const heavy = bag.assets[0].token;
await swap(owner, `the owner buys 60 tUSD of ${symbol(heavy)} on their own`, usd, heavy, 60n * ONE);
const terms = defaultRebalanceTerms(bag, await holdings(), { hub: usd, oracle, keeper: keeper.publicKey(), maxPerRun: 100n * ONE });
const balance = await pilot.createRebalance(terms, owner);
note("plan: rebalance above 5% drift, at most 2% cost, one signature", balance.hash);
const before = await pilot.position(balance.value);
const fixed = await run(balance.value);
check(fixed.length === 64, `The rebalance was refused: ${fixed}`);
note("run: the keeper rebalances", fixed);
const after = await pilot.position(balance.value);
console.log(`drift ${before.driftBps / 100}% -> ${after.driftBps / 100}%, value ${formatUnits(before.total)} -> ${formatUnits(after.total)}`);
check(after.driftBps < 100, "The bag is still off its weights");
for (const token of [usd, ...bag.assets.map((a) => a.token)]) check((await client.balance(token, address)) === 0n, "The contract kept something");

note("cancel: the owner ends the rebalancing", (await pilot.cancel(balance.value, owner)).hash);
const gone = await run(balance.value);
check(gone === "Cancelled", `Expected Cancelled, got ${gone}`);

const autopilot = { address, oracle, keeper: keeper.publicKey() };
await writeFile(FILE, `${JSON.stringify({ ...d, autopilot, transactions: [...d.transactions, ...txs] }, null, 2)}\n`);
const link = (kind, value) => `[\`${value}\`](https://stellar.expert/explorer/testnet/${kind}/${value})`;
await appendFile("DEPLOYMENT.md", `
## Autopilot

Added by \`scripts/autopilot.mjs\`. Automatic buying and rebalancing within limits the owner signs once.

| Contract | Address |
| --- | --- |
| Autopilot | ${link("contract", address)} |
| Demo price source, testnet only | ${link("contract", oracle)} |
| Keeper (the bot's account) | ${link("account", keeper.publicKey())} |

| Transaction | Hash |
| --- | --- |
${txs.map((t) => `| ${t.label} | ${link("tx", t.hash)} |`).join("\n")}
`);
console.log(`Autopilot ${address}, added to ${FILE} and DEPLOYMENT.md`);
