// Pays USDC on Base Sepolia, or Arbitrum Sepolia with SOURCE=arbitrum, and receives a bag on Stellar testnet, end to end:
//   1. Opens a small USDC/tUSD pool, because the demo bags trade against tUSD.
//   2. Burns USDC there, addressed to the order, with the order inside the burn.
//   3. Once Circle has signed, a new account that knows nothing but the burn's hash
//      reads the order from it, delivers the USDC and executes the order.
// Needs EVM_KEY_FILE: JSON with `key`, a testnet-only private key that holds some ETH there.
// Missing test USDC is brought over from Stellar first. To resume, set BURN_HASH.
// Run from the repository root: npx tsx stellar/scripts/cross-chain.mjs
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, erc20Abi, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, baseSepolia } from "viem/chains";
import { Address, Asset, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { CHAINS, decodeMessage, evmBurnCalls, evmMintCall, fetchAttestation, IRIS, planBurn, readPayload, stellarBurnOps, stellarMintOp } from "../../packages/stellar-bridge/src/index.ts";
import { BagClient, arrivalAddress, keypairSigner, orderFromBytes, orderToBytes, orderToScVal } from "../packages/sdk/src/index.ts";

const ONE = 10_000_000n; // Stellar units
// 0.1 USDC, in CCTP units. Small next to the pool below: quoteBag prices each asset on its own,
// so it does not see that all of them go through the same USDC/tUSD pool.
const PAY = 100_000n;
const { stellar } = CHAINS.testnet;
const [source, chain, evmRpc] = process.env.SOURCE === "arbitrum"
  ? [CHAINS.testnet.arbitrum, arbitrumSepolia, "https://sepolia-rollup.arbitrum.io/rpc"]
  : [CHAINS.testnet.base, baseSepolia, "https://sepolia.base.org"];
const d = JSON.parse(await readFile("stellar/app/public/deployment.json", "utf8"));
const { networkPassphrase, rpcUrl, registry, composer, venue, arrival } = d;
const usd = d.tokens[0].address;
const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const server = new rpc.Server(rpcUrl);
const account = privateKeyToAccount(JSON.parse(await readFile(process.env.EVM_KEY_FILE, "utf8")).key);
const evm = createPublicClient({ chain, transport: http(evmRpc) });
const wallet = createWalletClient({ account, chain, transport: http(evmRpc) });
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function submit(key, label, ...operations) {
  const builder = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: BASE_FEE, networkPassphrase }).setTimeout(120);
  // The bridge package may load its own copy of the SDK, whose objects this copy refuses.
  operations.forEach((op) => builder.addOperation(xdr.Operation.fromXDR(op.toXDR("base64"), "base64")));
  let tx = builder.build();
  if (operations[0].body.type === "invokeHostFunction") tx = await server.prepareTransaction(tx);
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${label}: ${done.status} ${sent.hash}`);
  console.log(`ok  Stellar: ${label}  ${sent.hash}`);
  return { hash: sent.hash, value: done.returnValue ? scValToNative(done.returnValue) : undefined };
}
async function send(label, call) {
  const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
  if ((await evm.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`${label}: reverted ${hash}`);
  console.log(`ok  ${source.name}: ${label}  ${hash}`);
  return hash;
}
async function attest(burn, hash) {
  for (;;) {
    const signed = await fetchAttestation("testnet", burn, hash);
    if (signed) return signed;
    await sleep(10_000);
  }
}
const client = new BagClient({ rpcUrl, networkPassphrase, registry, composer, venues: [venue.address], hubs: [usd] });
const newAccount = async () => {
  const key = Keypair.random();
  await server.fundAddress(key.publicKey());
  return key;
};

async function pay() {
  const [maker, owner] = await Promise.all([newAccount(), newAccount()]);
  await submit(maker, "buy 6 test USDC", Operation.changeTrust({ asset: usdc }),
    Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "9000", destination: maker.publicKey(), destAsset: usdc, destAmount: "6" }));
  await client.claimFaucet(usd, keypairSigner(maker));
  const now = Math.floor(Date.now() / 1000);
  await submit(maker, "add USDC/tUSD liquidity", new Contract(venue.address).call("add_liquidity",
    addr(stellar.usdc), addr(usd), i128(5n * ONE), i128(5n * ONE), i128(0n), i128(0n), addr(maker.publicKey()), nativeToScVal(BigInt(now + 600), { type: "u64" })));

  const held = await evm.readContract({ address: source.usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  if (held < PAY) {
    const top = planBurn({ from: stellar, to: source, recipient: account.address, amount: PAY, maxFee: 0n });
    const [approve, burn] = stellarBurnOps(top, maker.publicKey(), (await server.getLatestLedger()).sequence + 100);
    await submit(maker, "approve", approve);
    const { hash } = await submit(maker, `burn USDC for ${source.name}`, burn);
    const { message, attestation } = await attest(top, hash);
    await send("mint USDC", evmMintCall(top, message, attestation));
  }

  const maxFee = PAY / 100n;
  const least = (PAY - maxFee) * 10n;
  const quote = await client.quoteBag(0, stellar.usdc, least, { slippageBps: 300, maxPriceImpactBps: 5_000 });
  const order = {
    owner: owner.publicKey(), bagId: 0, tokenIn: stellar.usdc, minAmountIn: least,
    routes: quote.positions.map(({ leg }) => ({ venue: leg.venue, path: leg.path, minOut: leg.minOut })),
    deadline: Math.floor(Date.now() / 1000) + 7_200, nonce: new Uint8Array(randomBytes(32)),
  };
  const burn = planBurn({
    from: source, to: stellar, recipient: arrivalAddress(arrival, order, networkPassphrase),
    amount: PAY, maxFee, speed: "fast", payload: orderToBytes(order),
  });
  const [approve, deposit] = evmBurnCalls(burn);
  await send("approve", approve);
  await sleep(4_000); // the public RPC can lag behind its own receipt
  return send("burn USDC for the order", deposit);
}

const burnHash = process.env.BURN_HASH ?? (await pay());
console.log(`From here on only the burn's hash is used: ${burnHash}`);

let signed;
while (!signed) {
  const res = await fetch(`${IRIS.testnet}/v2/messages/${source.domain}?transactionHash=${burnHash}`);
  if (res.ok) signed = (await res.json()).messages.find((m) => m.status === "complete");
  if (!signed) await sleep(5_000);
}
const message = decodeMessage(signed.message);
const order = orderFromBytes(readPayload(message, stellar));
const target = arrivalAddress(arrival, order, networkPassphrase);
const expected = planBurn({ from: source, to: stellar, recipient: target, amount: message.amount, maxFee: message.maxFee, payload: orderToBytes(order) });
if (Buffer.compare(Buffer.from(expected.hookData), Buffer.from(message.hookData)) !== 0) throw new Error("The burn pays a different address than its order");
console.log(`Circle signed. Amount ${message.amount}, fee ${message.feeExecuted}`);

const executor = await newAccount();
await submit(executor, "deliver the USDC", stellarMintOp(expected, signed.message, signed.attestation));
const read = async (contract, method, ...args) => {
  const tx = new TransactionBuilder(await server.getAccount(executor.publicKey()), { fee: BASE_FEE, networkPassphrase })
    .addOperation(new Contract(contract).call(method, ...args)).setTimeout(60).build();
  return scValToNative((await server.simulateTransaction(tx)).result.retval);
};
const factory = await read(venue.address, "get_factory");
const pools = await Promise.all(order.routes.map((r) => read(factory, "get_pair", addr(r.path[0]), addr(r.path[1]))));
const { value } = await submit(executor, "execute the order", new Contract(arrival).call("execute", orderToScVal(order), xdr.ScVal.scvVec(pools.map(addr))));
for (const [i, r] of order.routes.entries()) {
  if ((await client.balance(r.path.at(-1), order.owner)) !== value[i] || value[i] < r.minOut) throw new Error("Wrong balance");
}
console.log(`The owner ${order.owner} holds the bag. They paid on ${source.name} and signed nothing on Stellar.`);
