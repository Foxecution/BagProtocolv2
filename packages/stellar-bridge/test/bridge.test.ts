import { test } from "vitest";
import assert from "node:assert/strict";
import { Asset, Keypair, Networks, StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Hex } from "viem";
import * as b from "../src/index";

const { stellar, base, arbitrum } = b.CHAINS.testnet;
const G = Keypair.random().publicKey();
const EVM: Hex = "0x000000000000000000000000000000000000dEaD";
const abi = parseAbi([
  "function approve(address,uint256)",
  "function depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)",
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
  "function receiveMessage(bytes,bytes)",
]);
const hex = (bytes: Uint8Array): Hex => `0x${Buffer.from(bytes).toString("hex")}`;
const u = (v: bigint | number, n: number) => BigInt(v).toString(16).padStart(n * 2, "0");
const plan = (from: b.Chain, to: b.Chain, recipient: string, extra: Partial<b.BurnRequest> = {}) => b.planBurn({ from, to, recipient, amount: BigInt(5_000_000), maxFee: BigInt(500), ...extra });

/** Builds the message Circle would sign for a burn, from the documented byte layout. */
function message(burn: b.Burn, over: { amount?: bigint; fee?: bigint } = {}): Hex {
  const v = { amount: burn.amount, fee: BigInt(0), ...over };
  const pad = (a: Uint8Array) => hex(a).slice(2).padStart(64, "0");
  const src = burn.from.usdc.startsWith("0x") ? burn.from.usdc.slice(2).toLowerCase().padStart(64, "0") : Buffer.from(StrKey.decodeContract(burn.from.usdc)).toString("hex");
  return `0x${u(1, 4) + u(burn.from.domain, 4) + u(burn.to.domain, 4) + u(7, 32) + u(0, 32) + u(0, 32) + pad(burn.destinationCaller) +
    u(burn.finality, 4) + u(burn.finality, 4) + u(1, 4) + src + pad(burn.mintRecipient) + u(v.amount, 32) + u(0, 32) + u(burn.maxFee, 32) + u(v.fee, 32) + u(0, 32) + hex(burn.hookData).slice(2)}`;
}

test("addresses are valid, and Stellar USDC is Circle's own asset", () => {
  for (const net of Object.values(b.CHAINS)) for (const c of Object.values(net) as b.Chain[]) {
    const all = [c.usdc, c.tokenMessenger, c.messageTransmitter, ...(c.kind === "stellar" ? [c.forwarder] : [])];
    for (const a of all) c.kind === "evm" ? assert.equal(getAddress(a), a) : assert.ok(StrKey.isValidContract(a), a);
  }
  const sac = (issuer: string, net: string) => new Asset("USDC", issuer).contractId(net);
  assert.equal(b.CHAINS.mainnet.stellar.usdc, sac("GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", Networks.PUBLIC));
  assert.equal(stellar.usdc, sac("GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", Networks.TESTNET));
});

test("selectors match their signatures", () => {
  for (const [sig, selector] of Object.entries(b.SELECTORS)) assert.equal(toFunctionSelector(sig), "0x" + selector);
});

for (const from of [base, arbitrum]) {
  test(`${from.name} to Stellar pays through the forwarder`, () => {
    const burn = plan(from, stellar, G, { speed: "fast" });
    const [approve, deposit] = b.evmBurnCalls(burn);
    assert.deepEqual(decodeFunctionData({ abi, data: approve.data as Hex }).args, [getAddress(from.tokenMessenger), BigInt(5_000_000)]);
    const forwarder = hex(StrKey.decodeContract(stellar.forwarder));
    const hook: Hex = `0x${"00".repeat(28)}00000038${Buffer.from(G).toString("hex")}`;
    assert.equal(deposit.data, encodeFunctionData({ abi, functionName: "depositForBurnWithHook", args: [BigInt(5_000_000), 27, forwarder, from.usdc as Hex, forwarder, BigInt(500), 1000, hook] }));
  });
}

test("Base to Arbitrum needs no hook, and mint calldata matches viem", () => {
  const burn = plan(base, arbitrum, EVM);
  const to: Hex = `0x${EVM.slice(2).toLowerCase().padStart(64, "0")}`;
  const zero: Hex = `0x${"00".repeat(32)}`;
  assert.equal(b.evmBurnCalls(burn)[1].data, encodeFunctionData({ abi, functionName: "depositForBurn", args: [BigInt(5_000_000), 3, to, base.usdc as Hex, zero, BigInt(500), 2000] }));
  const msg = message(burn);
  assert.equal(b.evmMintCall(burn, msg, "0x" + "ab".repeat(130)).data, encodeFunctionData({ abi, functionName: "receiveMessage", args: [msg, `0x${"ab".repeat(130)}`] }));
});

test("Stellar to Base burns in 7 decimals", () => {
  const [approve, deposit] = b.stellarBurnOps(plan(stellar, base, EVM), G, 123);
  const read = (op: xdr.Operation) => {
    if (op.body.type !== "invokeHostFunction") throw new Error("not a contract call");
    const f = op.body.invokeHostFunctionOp.hostFunction;
    if (f.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
    const c = f.invokeContract;
    return { fn: Buffer.from(c.functionName.bytes).toString(), args: c.args.map(scValToNative) };
  };
  assert.deepEqual(read(approve), { fn: "approve", args: [G, stellar.tokenMessenger, BigInt(50_000_000), 123] });
  const d = read(deposit);
  assert.equal(d.fn, "deposit_for_burn");
  assert.deepEqual([d.args[0], d.args[1], d.args[2], hex(d.args[3]), d.args[4], hex(d.args[5]), d.args[6], d.args[7]],
    [G, BigInt(50_000_000), 6, "0x" + EVM.slice(2).toLowerCase().padStart(64, "0"), stellar.usdc, "0x" + "00".repeat(32), BigInt(5_000), 2000]);
});

test("refuses what would lose or strand money", () => {
  assert.throws(() => plan(base, stellar, EVM), /G… or C…/);
  assert.throws(() => plan(base, stellar, G.slice(0, -1) + (G.endsWith("A") ? "B" : "A")), /G… or C…/);
  assert.throws(() => plan(stellar, base, G), /EVM address/);
  assert.throws(() => plan(stellar, base, "0x" + "0".repeat(40)), /EVM address/);
  assert.throws(() => plan(base, base, EVM), /same chain/);
  assert.throws(() => plan(stellar, base, EVM, { speed: "fast" }), /no Fast/);
  assert.throws(() => plan(stellar, base, EVM, { maxFee: BigInt(5_000_000) }), /fee limit/);
  assert.throws(() => b.assertCanReceive(G, false), /add USDC/);
});

test("an attested message must be our own burn", async () => {
  const burn = plan(base, stellar, G);
  const reply = (status: number, body?: unknown) => (async () => ({ status, ok: status === 200, json: async () => body })) as unknown as typeof fetch;
  const one = (m: string) => ({ messages: [{ status: "complete", message: m, attestation: "0xaa" }] });
  const get = (f: typeof fetch) => b.fetchAttestation("testnet", burn, "0x1", f);
  assert.equal(await get(reply(404)), null);
  assert.equal(await get(reply(200, { messages: [{ status: "pending_confirmations" }] })), null);
  assert.equal((await get(reply(200, one(message(burn)))))?.decoded.amount, BigInt(5_000_000));
  await assert.rejects(get(reply(500)), /USDC is safe/);
  await assert.rejects(get(reply(200, one(message(burn, { amount: BigInt(1) })))), /different amount/);
  await assert.rejects(get(reply(200, one(message(burn, { fee: BigInt(501) })))), /different fee/);
  await assert.rejects(get(reply(200, one(message(plan(base, stellar, Keypair.random().publicKey()))))), /different hook/);
});

test("a payload travels with the burn in both directions", () => {
  const payload = Uint8Array.from([1, 2, 3]);
  const toStellar = plan(base, stellar, G, { payload });
  assertPayload(toStellar);
  assertPayload(plan(base, stellar, G, { payload: new Uint8Array() }), new Uint8Array());
  const toBase = plan(stellar, base, EVM, { payload });
  assertPayload(toBase);
  const [, op] = b.stellarBurnOps(toBase, G, 123);
  assert.ok(Buffer.from(op.toXDR()).includes("deposit_for_burn_with_hook"));

  function assertPayload(burn: b.Burn, expected = payload) {
    assert.deepEqual(b.readPayload(b.decodeMessage(message(burn)), burn.to), expected);
  }
});
