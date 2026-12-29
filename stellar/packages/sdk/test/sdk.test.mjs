import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Keypair, Networks, SorobanDataBuilder, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr, Address } from "@stellar/stellar-sdk";
import {
  AutopilotClient, BagClient, BagError, applySlippage, arrivalAddress, assertOnlyExpectedApprovals, assertOnlyExpectedArms, assertOnlyExpectedTransfers, candidatePaths, formatUnits, keypairSigner, lendingRate, nextRunAt, orderFromBytes, orderToBytes, parseUnits, planTrades, quoteBestRoute, quoteInOrder, waitingFor,
} from "../dist/index.js";

const id = (n) => StrKey.encodeContract(new Uint8Array(32).fill(n));
const [USD, AAA, BBB, VENUE, POOL, COMPOSER, REGISTRY] = [1, 2, 3, 4, 5, 6, 7].map(id);
const buyer = Keypair.random();
const user = buyer.publicKey();
const code = (c) => (e) => e instanceof BagError && e.code === c;

const call = (source, fn, args, invocations = []) => ({ type: "execute", args: { source, function: fn, args }, invocations });
const legs = [
  { venue: VENUE, path: [USD, AAA], amountIn: 60n, minOut: 1n },
  { venue: VENUE, path: [USD, BBB], amountIn: 40n, minOut: 1n },
];
const swap = (leg, transfer = {}) =>
  call(leg.venue, "swap_exact_tokens_for_tokens", [], [
    call(transfer.token ?? leg.path[0], transfer.fn ?? "transfer", [user, POOL, transfer.amount ?? leg.amountIn]),
  ]);
const tree = (swaps) => [call(REGISTRY, "buy_bag", [user], [call(COMPOSER, "compose", [user], swaps)])];
const expected = { user, composer: COMPOSER, registry: REGISTRY, legs };

test("guard accepts exactly the quoted purchase", () => {
  assertOnlyExpectedTransfers(tree(legs.map((l) => swap(l))), expected);
});

test("guard refuses anything beyond it", () => {
  const extra = swap(legs[1]);
  extra.invocations.push(call(AAA, "transfer", [user, POOL, 1n]));
  const nested = swap(legs[1]);
  nested.invocations[0].invocations.push(call(AAA, "transfer", [user, POOL, 1n]));
  const bad = {
    "more spent": tree([swap(legs[0], { amount: 61n }), swap(legs[1])]),
    "another token": tree([swap(legs[0], { token: BBB }), swap(legs[1])]),
    "an approval": tree([swap(legs[0], { fn: "approve" }), swap(legs[1])]),
    "extra transfer": tree([swap(legs[0]), extra]),
    "nested transfer": tree([swap(legs[0]), nested]),
    "extra swap": tree([...legs.map((l) => swap(l)), swap(legs[0])]),
    "missing swap": tree([swap(legs[0])]),
    "second authorization": [...tree(legs.map((l) => swap(l))), call(USD, "transfer", [user, POOL, 1n])],
    "wrong contract": [call(VENUE, "buy_bag", [user], [])],
    nothing: [],
  };
  for (const [name, roots] of Object.entries(bad)) {
    assert.throws(() => assertOnlyExpectedTransfers(roots, expected), code("UNSAFE_AUTHORIZATION"), name);
  }
});

const STRATEGIES = id(8);
const LENDER = id(9);
const submit = (amount, type, children, o = {}) =>
  call(LENDER, "submit", [user, o.spender ?? user, o.to ?? user, [{ address: o.asset ?? USD, amount, request_type: type }]], children);
const strategyCall = (method, arms) => ({ user, strategies: STRATEGIES, registry: REGISTRY, composer: COMPOSER, base: USD, method, arms });

test("strategy guard accepts exactly the quoted arms", () => {
  const pay = call(USD, "transfer", [user, LENDER, 50n]);
  const [buy] = tree(legs.map((l) => swap(l)));
  assertOnlyExpectedArms([call(STRATEGIES, "open", [user], [buy, submit(50n, 0, [pay])])],
    strategyCall("open", [{ kind: "buy", legs }, { kind: "lend", pool: LENDER, amount: 50n }]));
  const sales = legs.map((l) => ({ ...l, path: [...l.path].reverse() }));
  assertOnlyExpectedArms(
    [call(STRATEGIES, "close", [user], [call(COMPOSER, "compose", [user], sales.map((l) => swap(l))), submit(50n, 1, [])])],
    strategyCall("close", [{ kind: "sell", legs: sales }, { kind: "withdraw", pool: LENDER, amount: 50n }]));
});

test("strategy guard refuses anything beyond them", () => {
  const pay = (o = {}) => call(o.token ?? USD, o.fn ?? "transfer", [user, o.to ?? LENDER, o.amount ?? 50n], o.children);
  const lendArm = strategyCall("open", [{ kind: "lend", pool: LENDER, amount: 50n }]);
  const open = (...arms) => [call(STRATEGIES, "open", [user], arms)];
  const bad = {
    "more lent": open(submit(51n, 0, [pay({ amount: 51n })])),
    "paid elsewhere": open(submit(50n, 0, [pay({ to: POOL })])),
    "a larger payment": open(submit(50n, 0, [pay({ amount: 51n })])),
    "another token": open(submit(50n, 0, [pay({ token: AAA })])),
    "an approval": open(submit(50n, 0, [pay({ fn: "approve" })])),
    "a nested call": open(submit(50n, 0, [pay({ children: [pay()] })])),
    "a second payment": open(submit(50n, 0, [pay(), pay()])),
    borrowing: open(submit(50n, 4, [pay()])),
    "another recipient": open(submit(50n, 0, [pay()], { to: POOL })),
    "an extra arm": open(submit(50n, 0, [pay()]), submit(50n, 0, [pay()])),
    "another pool": open(call(POOL, "submit", [user, user, user, []], [pay()])),
    "close instead of open": [call(STRATEGIES, "close", [user], [submit(50n, 0, [pay()])])],
    nothing: [],
  };
  for (const [name, roots] of Object.entries(bad)) {
    assert.throws(() => assertOnlyExpectedArms(roots, lendArm), code("UNSAFE_AUTHORIZATION"), name);
  }
  const out = strategyCall("close", [{ kind: "withdraw", pool: LENDER, amount: 50n }]);
  for (const node of [submit(50n, 1, [pay()]), submit(50n, 1, [], { to: POOL }), submit(49n, 1, [])]) {
    assert.throws(() => assertOnlyExpectedArms([call(STRATEGIES, "close", [user], [node])], out), code("UNSAFE_AUTHORIZATION"));
  }
});

test("lending rate follows Blend's three slopes", () => {
  const config = { index: 0, util: 5_000_000, r_base: 100_000, r_one: 400_000, r_two: 2_000_000, r_three: 10_000_000 };
  const at = (used) => lendingRate({
    config, data: { b_rate: 10n ** 12n, b_supply: 1_000_000n, d_rate: 10n ** 12n, d_supply: BigInt(used * 1e6), ir_mod: 10_000_000n },
  }, 1_000_000);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(at(0), 0);
  near(at(0.5), 0.05 * 0.5 * 0.9);
  near(at(0.95), 0.25 * 0.95 * 0.9);
  near(at(1), 1.25 * 0.9);
});

const pool = (ra, rb) => (x) => (x * 997n * rb) / (ra * 1000n + x * 997n);
function chain(pools, hubs = []) {
  return {
    venues: ["v1", "v2"], hubs,
    async quoteRoute(venue, path, amount) {
      for (let i = 0; i + 1 < path.length; i++) {
        const p = pools[`${venue}:${path[i]}>${path[i + 1]}`];
        if (!p) return null;
        amount = p(amount);
      }
      return amount;
    },
  };
}

test("routing picks the best venue and falls back to a hub", async () => {
  const c = chain({ "v1:A>B": pool(10n ** 12n, 10n ** 12n), "v2:A>B": pool(10n ** 12n, 2n * 10n ** 12n) });
  assert.equal((await quoteBestRoute(c, { tokenIn: "A", tokenOut: "B", amountIn: 10n ** 7n })).venue, "v2");
  const deep = pool(10n ** 12n, 10n ** 12n);
  const hub = chain({ "v1:A>H": deep, "v1:H>B": deep }, ["H"]);
  assert.deepEqual((await quoteBestRoute(hub, { tokenIn: "A", tokenOut: "B", amountIn: 10n ** 7n })).path, ["A", "H", "B"]);
  assert.deepEqual(candidatePaths("A", "B", ["A", "H", "H"]), [["A", "B"], ["A", "H", "B"]]);
});

test("routing refuses thin pools, missing routes and bad input", async () => {
  const c = chain({ "v1:A>B": pool(10n ** 10n, 10n ** 10n) });
  const q = (r, o) => quoteBestRoute(c, { tokenIn: "A", tokenOut: "B", amountIn: 10n ** 9n, ...r }, o);
  await assert.rejects(q({}), code("PRICE_IMPACT"));
  const ok = await q({}, { maxPriceImpactBps: 1_000 });
  assert.ok(ok.priceImpactBps > 850 && ok.priceImpactBps < 950, String(ok.priceImpactBps));
  await assert.rejects(q({ tokenOut: "Z" }), code("NO_ROUTE"));
  await assert.rejects(q({ tokenOut: "A" }), code("INVALID_INPUT"));
  await assert.rejects(q({ amountIn: 0n }), code("INVALID_INPUT"));
});

/** Pools that remember what was swapped, like the network inside one transaction. */
function run(reserves, legs) {
  const r = structuredClone(reserves);
  return legs.map(({ path, amountIn }) => path.slice(1).reduce((x, to, i) => {
    const pool = r.find((p) => path[i] in p && to in p);
    const out = (x * 997n * pool[to]) / (pool[path[i]] * 1000n + x * 997n);
    pool[path[i]] += x;
    pool[to] -= out;
    return out;
  }, amountIn));
}

test("swaps that meet in a pool are quoted in the order they run", async () => {
  const [thin, deep] = [10n ** 10n, 10n ** 13n];
  const reserves = [{ U: thin, H: thin }, { H: deep, A: deep }, { H: deep, B: deep }, { U: deep, C: deep }];
  const c = chain(Object.fromEntries(reserves.flatMap((p) => {
    const [a, b] = Object.keys(p);
    return [[`v1:${a}>${b}`, pool(p[a], p[b])], [`v1:${b}>${a}`, pool(p[b], p[a])]];
  })), ["H"]);
  const buys = ["A", "B", "C", "A"].map((tokenOut) => ({ tokenIn: "U", tokenOut, amountIn: 10n ** 8n }));
  const alone = await Promise.all(buys.map((r) => quoteBestRoute(c, r)));
  const legs = await quoteInOrder(c, buys);
  const real = run(reserves, legs);
  // The second swap through the thin pool would have missed the minimum it got when quoted alone.
  assert.ok(real[1] < alone[1].minOut && real[3] < alone[3].minOut);
  legs.forEach((l, i) => {
    assert.ok(real[i] >= l.minOut, `leg ${i}`);
    const off = Number(l.expectedOut - real[i]) / Number(real[i]);
    assert.ok(Math.abs(off) < 0.0002, `leg ${i} is off by ${off}`);
  });
  assert.deepEqual([legs[0], legs[2]], [alone[0], alone[2]]);
  assert.ok(legs[3].priceImpactBps > legs[1].priceImpactBps && legs[1].priceImpactBps > legs[0].priceImpactBps);
  // Selling back the other way meets in the same pools.
  const sales = ["A", "B"].map((tokenIn) => ({ tokenIn, tokenOut: "U", amountIn: 10n ** 8n }));
  const sold = await quoteInOrder(c, sales);
  run(reserves, sold).forEach((out, i) => assert.ok(out >= sold[i].minOut));
  assert.deepEqual(await quoteInOrder(c, [null, buys[0]]), [null, alone[0]]);
  await assert.rejects(quoteInOrder(c, Array(6).fill(buys[0])), code("PRICE_IMPACT"));
});

test("amounts", () => {
  assert.equal(parseUnits("12.5"), 125_000_000n);
  assert.equal(formatUnits(125_000_000n), "12.5");
  assert.equal(formatUnits(1n), "0.0000001");
  for (const bad of ["", "1,5", "-1", "1e3", "0.12345678", "."]) assert.throws(() => parseUnits(bad), code("INVALID_INPUT"));
  assert.equal(applySlippage(10_000n, 50), 9_950n);
  assert.equal(applySlippage(1n, 50), 1n);
  assert.throws(() => applySlippage(1n, 9_000), code("INVALID_INPUT"));
});

// ---- The whole client against a fake RPC server ----

const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const vec = (v) => xdr.ScVal.scvVec(v);
const map = (o) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k] })));
const invocation = (contract, fn, args, sub = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: sub,
  });

function fakeServer({ steal = false, status = "SUCCESS", account } = {}) {
  const [sent, simulated] = [[], []];
  const owner = account ?? user;
  const answer = (retval, auth = []) => ({
    _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "100",
    transactionData: new SorobanDataBuilder(), result: { auth, retval },
  });
  return {
    sent,
    simulated,
    getAccount: async (a) => new Account(a, "1"),
    async simulateTransaction(tx) {
      const { contractAddress, functionName, args } = tx.operations[0].func.value ?? tx.operations[0].func.invokeContract;
      const fn = String(functionName);
      if (fn === "get_bag") {
        return answer(map({
          creator: addr(user), name: nativeToScVal("Duo", { type: "string" }), created_at: nativeToScVal(5n, { type: "u64" }),
          assets: vec([[AAA, 6000], [BBB, 4000]].map(([t, w]) => map({ token: addr(t), weight_bps: nativeToScVal(w, { type: "u32" }) }))),
        }));
      }
      if (fn === "split") return answer(vec([i128(600_000n), i128(400_000n)]));
      if (fn === "quote") return answer(args[2]);
      assert.equal(fn, "buy_bag");
      simulated.push(tx);
      const transfer = (n) => invocation(USD, "transfer", [addr(owner), addr(POOL), i128(n)]);
      const swapInv = (n) => invocation(VENUE, "swap_exact_tokens_for_tokens", [], [transfer(n)]);
      const root = invocation(REGISTRY, "buy_bag", args, [
        invocation(COMPOSER, "compose", [addr(owner)], [swapInv(600_000n), swapInv(steal ? 999_999n : 400_000n)]),
      ]);
      return answer(xdr.ScVal.scvVoid(), [new xdr.SorobanAuthorizationEntry({
        credentials: account
          ? xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
              address: new Address(account).toScAddress(), nonce: 7n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
            }))
          : xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: root,
      })]);
    },
    async sendTransaction(tx) { sent.push(tx); return { status: "PENDING", hash: "abc" }; },
    pollTransaction: async () => ({ status, returnValue: vec([i128(599_000n), i128(399_000n)]) }),
  };
}
const client = (server) => new BagClient({ rpcUrl: "", registry: REGISTRY, composer: COMPOSER, venues: [VENUE], server });

test("client quotes and buys a bag", async () => {
  const server = fakeServer();
  const bag = client(server);
  const quote = await bag.quoteBag(0, USD, 1_000_000n);
  assert.equal((await bag.getBag(0)).name, "Duo");
  assert.deepEqual(quote.positions.map((p) => p.leg.minOut), [597_000n, 398_000n]);
  const result = await bag.buyBag(quote, keypairSigner(buyer));
  assert.deepEqual(result, { hash: "abc", value: [599_000n, 399_000n] });
  assert.equal(server.sent[0].signatures.length, 1);
  // The simulation reported no slack, so the client has to add some.
  const { resources, resourceFee } = server.sent[0].toEnvelope().value.tx.ext.value;
  assert.ok(resources.instructions >= 500_000 && resources.writeBytes >= 256 && BigInt(resourceFee) > 100n);
});

test("client never signs when the simulation asks for more", async () => {
  const server = fakeServer({ steal: true });
  const bag = client(server);
  let signed = false;
  const signer = { address: user, signTransaction: async (x) => ((signed = true), x) };
  await assert.rejects(bag.buyBag(await bag.quoteBag(0, USD, 1_000_000n), signer), code("UNSAFE_AUTHORIZATION"));
  assert.equal(signed, false);
  assert.equal(server.sent.length, 0);
});

test("client rejects altered transactions, old quotes and failed results", async () => {
  const server = fakeServer({ status: "FAILED" });
  const bag = client(server);
  const quote = await bag.quoteBag(0, USD, 1_000_000n);
  const swapTx = { address: user, async signTransaction(x) {
    const t = TransactionBuilder.fromXDR(x, Networks.TESTNET);
    return TransactionBuilder.cloneFrom(t, { fee: "999999" }).build().toXDR();
  } };
  await assert.rejects(bag.buyBag(quote, swapTx), code("UNSAFE_AUTHORIZATION"));
  assert.equal(server.sent.length, 0);
  await assert.rejects(bag.buyBag({ ...quote, deadline: 1 }, keypairSigner(buyer)), code("QUOTE_EXPIRED"));
  await assert.rejects(bag.buyBag(quote, keypairSigner(buyer)), (e) => code("TRANSACTION_FAILED")(e) && e.txHash === "abc");
});

const contractSigner = (address, signPayload) => ({ address, signPayload, feePayer: keypairSigner(buyer) });

test("a contract account signs the purchase and another account pays the fee", async () => {
  const account = id(8);
  const server = fakeServer({ account });
  const bag = client(server);
  const payloads = [];
  const signer = contractSigner(account, async (p) => (payloads.push(p), nativeToScVal(new Uint8Array(3309), { type: "bytes" })));
  await bag.buyBag(await bag.quoteBag(0, USD, 1_000_000n), signer);
  assert.deepEqual(payloads.map((p) => p.length), [32]);
  // Simulated again with the signature, so that the network checks and prices it.
  assert.equal(server.simulated.length, 2);
  const [tx] = server.sent;
  assert.equal(tx.source, user);
  assert.equal(tx.sequence, "2");
  assert.equal(tx.operations[0].auth.length, 1);
  assert.equal(scValToNative(tx.operations[0].auth[0].credentials.address.signature).length, 3309);
});

test("a contract account never signs more than the quote, or for someone else", async () => {
  const refuse = async () => assert.fail("signed");
  const greedy = client(fakeServer({ account: id(8), steal: true }));
  await assert.rejects(greedy.buyBag(await greedy.quoteBag(0, USD, 1_000_000n), contractSigner(id(8), refuse)), code("UNSAFE_AUTHORIZATION"));
  // The simulation asks the fee payer instead of the contract account.
  const wrongPayer = client(fakeServer());
  await assert.rejects(wrongPayer.buyBag(await wrongPayer.quoteBag(0, USD, 1_000_000n), contractSigner(id(8), refuse)), code("UNSAFE_AUTHORIZATION"));
});

test("an order's address is fixed by everything in the order", () => {
  const owner = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(9));
  const order = {
    owner, bagId: 3, tokenIn: USD, minAmountIn: 99n, deadline: 1_800_000_000, nonce: new Uint8Array(32).fill(8),
    routes: [{ venue: VENUE, path: [USD, AAA], minOut: 60n }, { venue: VENUE, path: [USD, BBB], minOut: 40n }],
  };
  const at = (change) => arrivalAddress(REGISTRY, { ...order, ...change }, Networks.TESTNET);
  // scripts/arrival.mjs compares this calculation with the contract's own on testnet.
  assert.equal(at({}), "CDZUXHBRGZOO4UQFIW7MJN6UORT2D3NYJ4XNEXOHK2CYY2MHEH3QZOPO");
  const changes = [
    { owner: user }, { bagId: 4 }, { tokenIn: AAA }, { minAmountIn: 98n }, { deadline: 1_800_000_001 },
    { nonce: new Uint8Array(32) }, { routes: [order.routes[1], order.routes[0]] },
    { routes: [{ ...order.routes[0], minOut: 59n }, order.routes[1]] },
  ];
  assert.equal(new Set([at({}), ...changes.map(at)]).size, changes.length + 1);
  assert.deepEqual(orderFromBytes(orderToBytes(order)), order);
  for (const bad of [new Uint8Array(), new Uint8Array([1, 2, 3]), orderToBytes(order).slice(0, -4)]) {
    assert.throws(() => orderFromBytes(bad), code("INVALID_INPUT"));
  }
  assert.throws(() => at({ nonce: new Uint8Array(31) }), code("INVALID_INPUT"));
});

/** Answers the calls that orders make. `auth` is what the simulation asks the signer to authorize. */
function orderServer({ auth = () => [], pairs = true } = {}) {
  const server = fakeServer();
  const calls = [];
  const factory = id(20);
  return Object.assign(server, {
    calls,
    async simulateTransaction(tx) {
      const func = tx.operations[0].func;
      const { contractAddress, functionName, args } = func.value ?? func.invokeContract;
      const fn = String(functionName);
      const contract = Address.fromScAddress(contractAddress).toString();
      calls.push({ contract, fn, args });
      const answer = (retval, entries = []) => ({
        _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "100",
        transactionData: new SorobanDataBuilder(), result: { auth: entries, retval },
      });
      if (fn === "get_factory") {
        return pairs ? answer(addr(factory)) : { _parsed: true, id: "1", latestLedger: 1, events: [], error: "no such function" };
      }
      if (fn === "get_pair") return answer(addr(POOL));
      return answer(xdr.ScVal.scvVoid(), auth(contract, fn, args).map((rootInvocation) => new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation,
      })));
    },
  });
}
const ARRIVAL = id(21);
const orderClient = (server) => new BagClient({ rpcUrl: "", registry: REGISTRY, composer: COMPOSER, venues: [VENUE], arrival: ARRIVAL, server });
const later = () => Math.floor(Date.now() / 1000) + 600;
const paid = (change = {}) => ({
  owner: user, bagId: 0, tokenIn: USD, minAmountIn: 99n, deadline: later(), nonce: new Uint8Array(32).fill(8),
  routes: [{ venue: VENUE, path: [USD, AAA], minOut: 60n }, { venue: USD, path: [], minOut: 0n }], ...change,
});

test("anyone can execute an order, with the pools looked up", async () => {
  for (const [pairs, expectedPool] of [[true, POOL], [false, VENUE]]) {
    const server = orderServer({ pairs });
    const result = await orderClient(server).executeOrder(paid({ owner: StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(9)) }), keypairSigner(buyer));
    assert.equal(result.hash, "abc");
    const { contract, args } = server.calls.find((c) => c.fn === "execute");
    assert.equal(contract, ARRIVAL);
    // The leg that is already in the right token needs no pool.
    assert.deepEqual(scValToNative(args[1]), [expectedPool]);
  }
});

test("an order call that asks for the signer's authority is never signed", async () => {
  const server = orderServer({ auth: () => [invocation(USD, "transfer", [addr(user), addr(POOL), i128(1n)])] });
  const bag = orderClient(server);
  const signer = { address: user, signTransaction: async () => assert.fail("signed") };
  await assert.rejects(bag.executeOrder(paid(), signer), code("UNSAFE_AUTHORIZATION"));
  await assert.rejects(bag.callOpen(VENUE, "mint_and_forward", [], signer), code("UNSAFE_AUTHORIZATION"));
  await assert.rejects(bag.refundOrder(paid(), signer), code("UNSAFE_AUTHORIZATION"));
  assert.equal(server.sent.length, 0);
});

test("the owner can refund an order, and an expired one cannot be executed", async () => {
  const server = orderServer({ auth: (contract, fn, args) => [invocation(contract, fn, args)] });
  const bag = orderClient(server);
  assert.equal((await bag.refundOrder(paid(), keypairSigner(buyer))).hash, "abc");
  assert.equal(server.sent.length, 1);
  await assert.rejects(bag.executeOrder(paid({ deadline: 1 }), keypairSigner(buyer)), code("QUOTE_EXPIRED"));
  await assert.rejects(client(server).executeOrder(paid(), keypairSigner(buyer)), code("INVALID_INPUT"));
});

const PILOT = id(10);
const approve = (o = {}) =>
  call(o.token ?? USD, o.fn ?? "approve", [o.from ?? user, o.spender ?? PILOT, o.amount ?? 100n, 999], o.children);

test("plan guard accepts allowances for the plan and nothing else", () => {
  const want = { user, contract: PILOT, method: "create_dca", first: user, approvals: new Map([[USD, 100n]]) };
  const create = (...children) => [call(PILOT, "create_dca", [user], children)];
  assertOnlyExpectedApprovals(create(approve()), want);
  assertOnlyExpectedApprovals([call(PILOT, "cancel", [3n], [approve({ amount: 0n })])], { ...want, method: "cancel", first: 3n });
  const bad = {
    "a larger allowance": create(approve({ amount: 101n })),
    "another token": create(approve({ token: AAA })),
    "another spender": create(approve({ spender: POOL })),
    "a transfer": create(approve({ fn: "transfer" })),
    "two allowances": create(approve(), approve()),
    "a nested call": create(approve({ children: [approve()] })),
    "another method": [call(PILOT, "cancel", [user], [])],
    "another contract": [call(POOL, "create_dca", [user], [])],
    "a second authorization": [...create(approve()), approve()],
    nothing: [],
  };
  for (const [name, roots] of Object.entries(bad)) {
    assert.throws(() => assertOnlyExpectedApprovals(roots, want), code("UNSAFE_AUTHORIZATION"), name);
  }
});

test("a plan is due once per period, counted from its start", () => {
  const plan = { kind: "dca", createdAt: 1_000, runs: 0, lastRunAt: 0, cancelled: false, terms: { runs: 3, period: 100, expiresAt: 1_300 } };
  assert.equal(waitingFor(plan, 1_000), null);
  const later = { ...plan, runs: 1, lastRunAt: 1_190 };
  assert.equal(nextRunAt(later), 1_200);
  assert.equal(waitingFor(later, 1_199), "TooEarly");
  assert.equal(waitingFor(later, 1_200), null);
  assert.equal(waitingFor(later, 1_300), "Expired");
  assert.equal(waitingFor({ ...later, runs: 3 }, 1_200), "Finished");
  assert.equal(waitingFor({ ...later, cancelled: true }, 1_200), "Cancelled");
  const balance = { ...later, kind: "rebalance", terms: { maxRuns: 3, cooldown: 100, expiresAt: 1_400 } };
  assert.equal(nextRunAt(balance), 1_290);
});

test("rebalancing sells the excess within the limits and buys what is missing", () => {
  const position = { held: [80n, 5n, 15n], values: [8_000n, 500n, 1_500n], gaps: [3_000n, -1_000n, -2_000n] };
  const free = { budgets: [100n, 0n, 0n], maxPerRun: 10_000n };
  const trades = planTrades(position, [0n, 0n, 0n], free);
  assert.deepEqual(trades, { sells: [{ asset: 0, amount: 30n }], buys: [{ asset: 1, amount: 3_334n }, { asset: 2, amount: 6_666n }] });
  assert.equal(planTrades(position, [0n, 0n, 0n], { ...free, maxPerRun: 1_000n }).sells[0].amount, 10n);
  assert.equal(planTrades(position, [95n, 0n, 0n], free).sells[0].amount, 5n);
  assert.deepEqual(planTrades(position, [100n, 0n, 0n], free).sells, []);
});

test("a refusal counts only when the plan contract itself gave it", () => {
  const pilot = new AutopilotClient({}, PILOT);
  const failed = (contract) => new BagError("SIMULATION_FAILED", "HostError: Error(Contract, #11)", undefined, { contract, code: 11 });
  assert.equal(pilot.refusal(failed(PILOT)), "PriceNotReached");
  assert.equal(pilot.refusal(failed(POOL)), null);
  assert.equal(pilot.refusal(new Error("offline")), null);
});

test("a new bag leaves room for others published while the wallet is open", async () => {
  const server = fakeServer();
  const contract = Address.fromString(REGISTRY).toScAddress();
  const entry = (name, n) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract, key: vec([xdr.ScVal.scvSymbol(name), nativeToScVal(n, { type: "u32" })]), durability: xdr.ContractDataDurability.persistent,
  }));
  server.simulateTransaction = async () => ({
    _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "100",
    transactionData: new SorobanDataBuilder().setReadWrite([entry("Bag", 5), entry("Buys", 5)]),
    result: { auth: [invocation(REGISTRY, "create_bag", [])].map((root) => new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root,
    })), retval: nativeToScVal(5, { type: "u32" }) },
  });
  const bag = new BagClient({ rpcUrl: "https://x.invalid", registry: REGISTRY, composer: COMPOSER, venues: [VENUE], server });
  let signed;
  const signer = keypairSigner(buyer);
  await bag.createBag("Solo", [{ token: AAA, weightBps: 10_000 }], {
    ...signer, signTransaction: (tx, network) => { signed = TransactionBuilder.fromXDR(tx, network); return signer.signTransaction(tx, network); },
  });
  const keys = new SorobanDataBuilder(signed.toEnvelope().v1.tx.ext.sorobanData).getReadWrite().map((k) => scValToNative(k.contractData.key));
  assert.deepEqual(keys, [["Bag", 5], ["Buys", 5], ...[6, 7, 8, 9, 10, 11, 12, 13].map((n) => ["Bag", n])]);
});
