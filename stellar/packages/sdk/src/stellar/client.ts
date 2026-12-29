import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  buildInvocationTree,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { quoteBestRoute, quoteInOrder } from "../routing.js";
import {
  BagError,
  type ChainQuoter,
  type Leg,
  type QuotedLeg,
  type QuoteOptions,
  type Signer,
  type SwapRequest,
} from "../types.js";
import { assertOnlyExpectedTransfers } from "./auth-guard.js";
import { arrivalAddress, orderToScVal, type ArrivalOrder } from "./arrival.js";
import { authorizeForContract, isContractSigner, type ContractSigner } from "./contract-signer.js";
import type { InvocationTree } from "./sdk-types.js";

export interface StellarConfig {
  rpcUrl: string;
  networkPassphrase?: string;
  registry: string;
  composer: string;
  venues: string[];
  hubs?: string[];
  /** BAG Arrival, for orders paid from another chain. */
  arrival?: string;
  /** Replaces the RPC client, for tests. */
  server?: Pick<rpc.Server, "getAccount" | "simulateTransaction" | "sendTransaction" | "pollTransaction">;
}

export interface Bag {
  id: number;
  creator: string;
  name: string;
  assets: { token: string; weightBps: number }[];
  createdAt: number;
}

export interface BagQuote {
  bagId: number;
  tokenIn: string;
  amountIn: bigint;
  /** One entry per asset in the bag's order. `leg` is null for the payment token's own share. */
  positions: { token: string; weightBps: number; amountIn: bigint; leg: QuotedLeg | null }[];
  /** Unix seconds. Execution fails after this. */
  deadline: number;
}

export interface TxResult<T> {
  hash: string;
  value: T;
}

/** @internal Encoders shared with the strategy client. */
export const arg = {
  address: (v: string) => new Address(v).toScVal(),
  i128: (v: bigint) => nativeToScVal(v, { type: "i128" }),
  u32: (v: number) => nativeToScVal(v, { type: "u32" }),
  u64: (v: number) => nativeToScVal(BigInt(v), { type: "u64" }),
  string: (v: string) => nativeToScVal(v, { type: "string" }),
  path: (v: string[]) => xdr.ScVal.scvVec(v.map((a) => new Address(a).toScVal())),
};

/** A contract struct: a map whose keys must be sorted symbols. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })),
  );
}

/** @internal A null leg is an asset that needs no swap; the contract ignores its route. */
export const encodeRoute = (leg: Leg | null, placeholder: string): xdr.ScVal =>
  struct({
    venue: arg.address(leg?.venue ?? placeholder),
    path: arg.path(leg?.path ?? []),
    min_out: arg.i128(leg?.minOut ?? 0n),
  });

// Read-only calls are only simulated, so this account does not need to exist.
const READER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** @internal */
export const QUOTE_LIFETIME = 300;

/** Quotes, buys and publishes bags on Stellar. */
export class BagClient implements ChainQuoter {
  readonly venues: readonly string[];
  readonly hubs: readonly string[];
  readonly #server: NonNullable<StellarConfig["server"]>;
  readonly #passphrase: string;

  constructor(readonly config: StellarConfig) {
    this.venues = config.venues;
    this.hubs = config.hubs ?? [];
    this.#passphrase = config.networkPassphrase ?? Networks.TESTNET;
    this.#server = config.server ?? new rpc.Server(config.rpcUrl);
  }

  // ---- Reading ----

  async bagCount(): Promise<number> {
    return this.read<number>(this.config.registry, "bag_count");
  }

  async getBag(id: number): Promise<Bag> {
    const raw = await this.read<{
      creator: string;
      name: string;
      assets: { token: string; weight_bps: number }[];
      created_at: bigint;
    }>(this.config.registry, "get_bag", arg.u32(id));
    return {
      id,
      creator: raw.creator,
      name: raw.name,
      assets: raw.assets.map((a) => ({ token: a.token, weightBps: a.weight_bps })),
      createdAt: Number(raw.created_at),
    };
  }

  async buys(id: number): Promise<number> {
    return this.read<number>(this.config.registry, "buys", arg.u32(id));
  }

  async balance(token: string, owner: string): Promise<bigint> {
    return this.read<bigint>(token, "balance", arg.address(owner));
  }

  /** A failed simulation means this venue cannot fill the route. */
  async quoteRoute(venue: string, path: string[], amountIn: bigint): Promise<bigint | null> {
    try {
      return await this.read<bigint>(
        this.config.composer,
        "quote",
        arg.address(venue),
        arg.path(path),
        arg.i128(amountIn),
      );
    } catch (error) {
      if (error instanceof BagError && error.code === "SIMULATION_FAILED") return null;
      throw error;
    }
  }

  // ---- Quoting ----

  quoteSwap(request: SwapRequest, options?: QuoteOptions): Promise<QuotedLeg> {
    return quoteBestRoute(this, request, options);
  }

  /** Quotes for swaps that will run in this order in one transaction, such as the legs of `compose`. */
  quoteSwaps(requests: readonly SwapRequest[], options?: QuoteOptions): Promise<QuotedLeg[]>;
  quoteSwaps(requests: readonly (SwapRequest | null)[], options?: QuoteOptions): Promise<(QuotedLeg | null)[]>;
  quoteSwaps(requests: readonly (SwapRequest | null)[], options?: QuoteOptions): Promise<(QuotedLeg | null)[]> {
    return quoteInOrder(this, requests, options);
  }

  async quoteBag(bagId: number, tokenIn: string, amountIn: bigint, options?: QuoteOptions): Promise<BagQuote> {
    return (await this.quoteBags([{ bagId, amountIn }], tokenIn, options))[0]!;
  }

  /** Quotes for purchases that will run in this order in one transaction. */
  async quoteBags(purchases: readonly { bagId: number; amountIn: bigint }[], tokenIn: string, options?: QuoteOptions): Promise<BagQuote[]> {
    const plans = await Promise.all(purchases.map(async ({ bagId, amountIn }) => {
      if (amountIn <= 0n) throw new BagError("INVALID_INPUT", "Amount must be positive.");
      const [bag, parts] = await Promise.all([
        this.getBag(bagId),
        this.read<bigint[]>(this.config.registry, "split", arg.u32(bagId), arg.i128(amountIn)),
      ]);
      return bag.assets.map(({ token, weightBps }, i) => ({ token, weightBps, amountIn: parts[i]! }));
    }));
    const legs = await this.quoteSwaps(
      plans.flat().map((p) => (p.token === tokenIn ? null : { tokenIn, tokenOut: p.token, amountIn: p.amountIn })),
      options,
    );
    let next = 0;
    return purchases.map(({ bagId, amountIn }, i) => ({
      bagId, tokenIn, amountIn, deadline: now() + QUOTE_LIFETIME,
      positions: plans[i]!.map((p) => ({ ...p, leg: legs[next++]! })),
    }));
  }

  // ---- Transactions ----

  /** Buys every asset of the bag in one transaction. Resolves to the amounts received. */
  async buyBag(quote: BagQuote, signer: Signer | ContractSigner): Promise<TxResult<bigint[]>> {
    checkDeadline(quote.deadline);
    const routes = quote.positions.map(({ leg }) => encodeRoute(leg, this.config.composer));
    const legs = quote.positions.flatMap(({ leg }) => (leg ? [leg] : []));
    const { registry, composer } = this.config;
    return this.invoke<bigint[]>(
      signer,
      registry,
      "buy_bag",
      [
        arg.address(signer.address),
        arg.u32(quote.bagId),
        arg.address(quote.tokenIn),
        arg.i128(quote.amountIn),
        xdr.ScVal.scvVec(routes),
        arg.u64(quote.deadline),
      ],
      (roots) => assertOnlyExpectedTransfers(roots, { user: signer.address, composer, registry, legs }),
    );
  }

  /** Runs any set of swaps atomically, without a bag. */
  async compose(legs: Leg[], signer: Signer | ContractSigner, deadline = now() + QUOTE_LIFETIME): Promise<TxResult<bigint[]>> {
    checkDeadline(deadline);
    const { composer } = this.config;
    const encoded = legs.map((leg) =>
      struct({
        venue: arg.address(leg.venue),
        path: arg.path(leg.path),
        amount_in: arg.i128(leg.amountIn),
        min_out: arg.i128(leg.minOut),
      }),
    );
    return this.invoke<bigint[]>(
      signer,
      composer,
      "compose",
      [arg.address(signer.address), xdr.ScVal.scvVec(encoded), arg.u64(deadline)],
      (roots) => assertOnlyExpectedTransfers(roots, { user: signer.address, composer, legs }),
    );
  }

  async createBag(
    name: string,
    assets: { token: string; weightBps: number }[],
    signer: Signer | ContractSigner,
  ): Promise<TxResult<number>> {
    if (assets.reduce((sum, a) => sum + a.weightBps, 0) !== 10_000) {
      throw new BagError("INVALID_INPUT", "Weights must add up to 100%.");
    }
    const { registry } = this.config;
    return this.invoke<number>(
      signer,
      registry,
      "create_bag",
      [
        arg.address(signer.address),
        arg.string(name),
        xdr.ScVal.scvVec(
          assets.map((a) => struct({ token: arg.address(a.token), weight_bps: arg.u32(a.weightBps) })),
        ),
      ],
      (roots) => expectSingleCall(roots, registry, "create_bag"),
      "Bag",
    );
  }

  /** Testnet demo tokens only. */
  async claimFaucet(token: string, signer: Signer | ContractSigner): Promise<TxResult<bigint>> {
    return this.invoke<bigint>(signer, token, "faucet", [arg.address(signer.address)], (roots) =>
      expectSingleCall(roots, token, "faucet"),
    );
  }

  // ---- Orders paid from another chain ----

  /** Where to send the money for an order. */
  orderAddress(order: ArrivalOrder): string {
    return arrivalAddress(this.arrival(), order, this.#passphrase);
  }

  /** Buys the bag for the order's owner once the money is there. `signer` only pays the fee and may be anyone. */
  async executeOrder(order: ArrivalOrder, signer: Signer): Promise<TxResult<bigint[]>> {
    checkDeadline(order.deadline);
    const pools: string[] = [];
    for (const { venue, path } of order.routes) {
      if (path.length) pools.push(await this.firstPool(venue, path));
    }
    return this.callOpen<bigint[]>(this.arrival(), "execute", [orderToScVal(order), arg.path(pools)], signer);
  }

  /** Sends an order's money to its owner. Before the deadline only the owner can sign this. */
  async refundOrder(order: ArrivalOrder, signer: Signer, token = order.tokenIn): Promise<TxResult<bigint>> {
    const args = [orderToScVal(order), arg.address(token)];
    return this.invoke<bigint>(signer, this.arrival(), "refund", args, (roots) => {
      if (roots.length) expectSingleCall(roots, this.arrival(), "refund");
    });
  }

  /** Sends a call anyone may make. Refuses it if it asks for the signer's authority over anything. */
  async callOpen<T>(contract: string, method: string, args: xdr.ScVal[], signer: Signer): Promise<TxResult<T>> {
    return this.invoke<T>(signer, contract, method, args, (roots) => {
      if (roots.length) throw new BagError("UNSAFE_AUTHORIZATION", `Refusing to sign: ${method} should not need your permission.`);
    });
  }

  private arrival(): string {
    if (!this.config.arrival) throw new BagError("INVALID_INPUT", "No Arrival contract is configured.");
    return this.config.arrival;
  }

  /** @internal The contract that takes the input of a swap: Soroswap's pair, or the venue itself if it has no pairs. */
  async firstPool(venue: string, path: string[]): Promise<string> {
    let factory: string;
    try {
      factory = await this.read<string>(venue, "get_factory");
    } catch (error) {
      if (error instanceof BagError && error.code === "SIMULATION_FAILED") return venue;
      throw error;
    }
    return this.read<string>(factory, "get_pair", arg.address(path[0]!), arg.address(path[1]!));
  }

  // ---- Plumbing ----

  /** @internal */
  async read<T>(contract: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
    const tx = this.build(new Account(READER, "0"), contract, method, args);
    const sim = await this.simulate(tx);
    return scValToNative(sim.result!.retval) as T;
  }

  private build(source: Account, contract: string, method: string, args: xdr.ScVal[]) {
    return this.wrap(source, new Contract(contract).call(method, ...args));
  }

  private wrap(source: Account, operation: xdr.Operation) {
    return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(operation)
      .setTimeout(QUOTE_LIFETIME)
      .build();
  }

  private async simulate(tx: Parameters<rpc.Server["simulateTransaction"]>[0]) {
    const sim = await this.#server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new BagError("SIMULATION_FAILED", sim.error, undefined, refusedBy(sim.events));
    if (!sim.result) throw new BagError("SIMULATION_FAILED", "The network returned no result.");
    return sim;
  }

  /** @internal */
  async invoke<T>(
    signer: Signer | ContractSigner,
    contract: string,
    method: string,
    args: xdr.ScVal[],
    checkAuth: (roots: InvocationTree[]) => void,
    /** Name of the storage key that takes its number from a counter other people move too. */
    numbered?: string,
  ): Promise<TxResult<T>> {
    const payer = isContractSigner(signer) ? signer.feePayer : signer;
    const account = await this.#server.getAccount(payer.address);
    const sequence = account.sequenceNumber();
    let raw = this.build(account, contract, method, args);
    let sim = await this.simulate(raw);
    checkAuth(sim.result!.auth.map((entry) => buildInvocationTree(entry.rootInvocation)));

    if (isContractSigner(signer)) {
      const auth = await authorizeForContract(sim.result!.auth, signer, sim.latestLedger, this.#passphrase);
      const call = raw.operations[0] as Operation.InvokeHostFunction;
      raw = this.wrap(new Account(payer.address, sequence), Operation.invokeHostFunction({ func: call.func, auth }));
      // The first simulation does not run the account's own check. This one does, and prices it.
      sim = await this.simulate(raw);
    }

    addHeadroom(sim);
    if (numbered) allowLaterNumbers(sim, numbered);
    const prepared = rpc.assembleTransaction(raw, sim).build();
    const signedXdr = await payer.signTransaction(prepared.toXDR(), this.#passphrase);
    const signed = TransactionBuilder.fromXDR(signedXdr, this.#passphrase);
    // The hash covers everything but signatures: a wallet must not alter the transaction.
    if (hex(signed.hash()) !== hex(prepared.hash())) {
      throw new BagError("UNSAFE_AUTHORIZATION", "The wallet returned a different transaction.");
    }

    const sent = await this.#server.sendTransaction(signed);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      throw new BagError("SUBMIT_FAILED", `The network did not accept the transaction (${sent.status}).`, sent.hash);
    }
    const done = await this.#server.pollTransaction(sent.hash, { attempts: 30 });
    if (done.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { hash: sent.hash, value: (done.returnValue ? scValToNative(done.returnValue) : undefined) as T };
    }
    if (done.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new BagError("TRANSACTION_FAILED", "The transaction failed and nothing was swapped.", sent.hash);
    }
    throw new BagError("UNCONFIRMED", "Not confirmed yet. Check the transaction before trying again.", sent.hash);
  }
}

/** Signs with a secret key. For scripts and tests, never for a browser. */
export function keypairSigner(keypair: Keypair): Signer {
  return {
    address: keypair.publicKey(),
    async signTransaction(envelope, networkPassphrase) {
      const tx = TransactionBuilder.fromXDR(envelope, networkPassphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

/**
 * The simulated limits have no slack, and pool state changes between simulation and
 * execution. Without this, a transaction can fail by a few instructions, or by the
 * bytes of one stored amount that interest kept above zero.
 */
function addHeadroom(sim: rpc.Api.SimulateTransactionSuccessResponse): void {
  const used = sim.transactionData.build().resources;
  const extra = Math.max(Math.ceil(used.instructions * 0.15), 500_000);
  const extraBytes = Math.max(Math.ceil(used.writeBytes * 0.1), 256);
  const fee = (BigInt(sim.minResourceFee) * 12n) / 10n + BigInt(Math.ceil(extra / 200) + extraBytes * 10);
  sim.transactionData
    .setResources(used.instructions + extra, used.diskReadBytes, used.writeBytes + extraBytes)
    .setResourceFee(fee);
  sim.minResourceFee = fee.toString();
}

/** Error numbers mean nothing without the contract that gave them, which is the last one to fail by itself. */
function refusedBy(events: xdr.DiagnosticEvent[] = []): BagError["refusedBy"] {
  for (const { event } of [...events].reverse()) {
    if (!event.contractId || event.body.type !== "v0") continue;
    const data: unknown = scValToNative(event.body.v0.data);
    if (Array.isArray(data) && data[0] === "failing with contract error") {
      return { contract: StrKey.encodeContract(event.contractId.value), code: Number(data[1]) };
    }
  }
  return undefined;
}

/** How many others may publish between a simulation and its transaction. */
const LATER_NUMBERS = 8;
/** Stroops per extra entry. More than the network asks; what is not used is refunded. */
const ENTRY_FEE = 20_000n;
/** The network counts every listed entry that exists by then as written, whole. A plan is about 800 bytes. */
const ENTRY_BYTES = 2_000;

/**
 * A transaction may only write what it listed before signing. One that creates number 5
 * would fail if someone else took 5 while the wallet was open, so it lists 6 and on too.
 */
function allowLaterNumbers(sim: rpc.Api.SimulateTransactionSuccessResponse, name: string): void {
  const later = sim.transactionData.getReadWrite().flatMap((entry) => {
    if (entry.type !== "contractData") return [];
    const { contract, key, durability } = entry.contractData;
    const [label, number] = key.type === "scvVec" ? (scValToNative(key) as unknown[]) : [];
    if (label !== name || (typeof number !== "bigint" && typeof number !== "number")) return [];
    return Array.from({ length: LATER_NUMBERS }, (_, i) => {
      const next = typeof number === "bigint" ? arg.u64(Number(number) + i + 1) : arg.u32(number + i + 1);
      return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({ contract, key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), next]), durability }),
      );
    });
  });
  const fee = BigInt(sim.minResourceFee) + ENTRY_FEE * BigInt(later.length);
  const { instructions, diskReadBytes, writeBytes } = sim.transactionData.build().resources;
  sim.transactionData
    .appendFootprint([], later)
    .setResources(instructions, diskReadBytes, writeBytes + ENTRY_BYTES * later.length)
    .setResourceFee(fee);
  sim.minResourceFee = fee.toString();
}

/** @internal */
export function expectSingleCall(roots: InvocationTree[], contract: string, fn: string): void {
  const root = roots[0];
  const call = root?.args as { source?: string; function?: string } | undefined;
  if (roots.length !== 1 || root!.invocations.length !== 0 || call?.source !== contract || call.function !== fn) {
    throw new BagError("UNSAFE_AUTHORIZATION", `Refusing to sign: ${fn} asks for more than it needs.`);
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** @internal */
export function now(): number {
  return Math.floor(Date.now() / 1000);
}

/** @internal */
export function checkDeadline(deadline: number): void {
  if (now() >= deadline) throw new BagError("QUOTE_EXPIRED", "This quote expired. Get a new one.");
}
