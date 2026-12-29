import { xdr } from "@stellar/stellar-sdk";
import { BagError, type Leg, type QuotedLeg, type QuoteOptions, type Signer } from "../types.js";
import { assertOnlyExpectedArms, type ExpectedArm } from "./auth-guard.js";
import {
  QUOTE_LIFETIME, arg, checkDeadline, encodeRoute, expectSingleCall, now, struct,
  type Bag, type BagClient, type BagQuote, type TxResult,
} from "./client.js";

const TOTAL_BPS = 10_000;
/** Blend v2 stores the value of one bToken with 12 decimals. */
const RATE_ONE = 1_000_000_000_000n;

export type Target = { kind: "bag"; bagId: number } | { kind: "lend"; pool: string };
export type Arm = Target & { weightBps: number };

export interface Strategy {
  id: number;
  creator: string;
  name: string;
  /** Paid in when opening and paid out when closing. */
  base: string;
  arms: Arm[];
  createdAt: number;
}

export interface OpenQuote {
  strategyId: number;
  base: string;
  amountIn: bigint;
  arms: (Arm & { amountIn: bigint; bag: BagQuote | null })[];
  deadline: number;
}

export interface HeldAsset {
  token: string;
  /** Recorded by the strategy, less anything since moved out of the wallet. */
  amount: bigint;
  /** Today's value in the base token, or null when no route can price it. */
  value: bigint | null;
}

export interface ArmPosition {
  arm: Arm;
  value: bigint | null;
  assets: HeldAsset[];
  /** Part of what this arm acquired is no longer in the wallet or the pool. */
  moved: boolean;
}

export interface StrategyPosition {
  deposited: bigint;
  withdrawn: bigint;
  /** Null when part of the position cannot be priced. Unknown is not zero. */
  value: bigint | null;
  /** withdrawn + value - deposited. Null when the value is unknown. */
  profit: bigint | null;
  arms: ArmPosition[];
}

export interface CloseQuote {
  strategyId: number;
  base: string;
  arms: (Arm & { shareBps: number; legs: (QuotedLeg | null)[]; withdraw: bigint; expectedOut: bigint; minOut: bigint })[];
  expectedOut: bigint;
  minOut: bigint;
  deadline: number;
}

interface RawPosition { deposited: bigint; withdrawn: bigint; holdings: bigint[][] }
interface RawReserve {
  config: { index: number; util: number; r_base: number; r_one: number; r_two: number; r_three: number };
  data: { b_rate: bigint; b_supply: bigint; d_rate: bigint; d_supply: bigint; ir_mod: bigint };
}
type RawTarget = ["Bag", number] | ["Lend", string];

/** Several swaps of one strategy can share a pool, so each moves the next one's price. */
const DEFAULTS: QuoteOptions = { slippageBps: 100 };

/** Splits one payment over bags and lending with one signature, and brings it back. */
export class StrategyClient {
  constructor(readonly bags: BagClient, readonly address: string) {}

  // ---- Reading ----

  count(): Promise<number> {
    return this.bags.read<number>(this.address, "count");
  }

  /** Lending pools that strategies on this contract may use. */
  pools(): Promise<string[]> {
    return this.bags.read<string[]>(this.address, "pools");
  }

  async get(id: number): Promise<Strategy> {
    const raw = await this.bags.read<{
      creator: string; name: string; base: string; created_at: bigint;
      arms: { target: RawTarget; weight_bps: number }[];
    }>(this.address, "get", arg.u32(id));
    return {
      id, creator: raw.creator, name: raw.name, base: raw.base, createdAt: Number(raw.created_at),
      arms: raw.arms.map(({ target, weight_bps }) => ({
        ...(target[0] === "Bag" ? { kind: "bag" as const, bagId: target[1] } : { kind: "lend" as const, pool: target[1] }),
        weightBps: weight_bps,
      })),
    };
  }

  /** Yearly interest a lender earns now, without compounding: 0.05 is 5%. */
  async lendingRate(pool: string, token: string): Promise<number> {
    const [reserve, config] = await Promise.all([
      this.reserve(pool, token),
      this.bags.read<{ bstop_rate: number }>(pool, "get_config"),
    ]);
    return lendingRate(reserve, config.bstop_rate);
  }

  /** What the user has in a strategy and what it is worth now. Null if never opened. */
  async position(user: string, id: number): Promise<StrategyPosition | null> {
    const [strategy, raw] = await Promise.all([this.get(id), this.raw(user, id)]);
    if (!raw) return null;
    const available = await this.available(user, strategy, raw.holdings);
    const arms = await Promise.all(strategy.arms.map(async (arm, i): Promise<ArmPosition> => {
      const held = raw.holdings[i]!;
      if (arm.kind === "lend") {
        const { shares, reserve } = await this.lent(user, arm.pool, strategy.base, held[0]!);
        const amount = (shares * reserve.data.b_rate) / RATE_ONE;
        return { arm, value: amount, assets: [{ token: strategy.base, amount, value: amount }], moved: shares < held[0]! };
      }
      const assets = await Promise.all(available[i]!.map(async ({ token, amount }): Promise<HeldAsset> => {
        if (token === strategy.base || amount === 0n) return { token, amount, value: amount };
        return { token, amount, value: await this.price(token, strategy.base, amount) };
      }));
      return { arm, value: sum(assets.map((a) => a.value)), assets, moved: assets.some((a, j) => a.amount < held[j]!) };
    }));
    const value = sum(arms.map((a) => a.value));
    return {
      deposited: raw.deposited, withdrawn: raw.withdrawn, value, arms,
      profit: value === null ? null : raw.withdrawn + value - raw.deposited,
    };
  }

  // ---- Quoting ----

  async quoteOpen(id: number, amountIn: bigint, options?: QuoteOptions): Promise<OpenQuote> {
    if (amountIn <= 0n) throw new BagError("INVALID_INPUT", "Amount must be positive.");
    const [strategy, parts] = await Promise.all([
      this.get(id),
      this.bags.read<bigint[]>(this.address, "split", arg.u32(id), arg.i128(amountIn)),
    ]);
    // All bags are bought in one transaction, so they are priced together.
    const quotes = await this.bags.quoteBags(
      strategy.arms.flatMap((arm, i) => (arm.kind === "bag" ? [{ bagId: arm.bagId, amountIn: parts[i]! }] : [])),
      strategy.base, { ...DEFAULTS, ...options },
    );
    const arms = strategy.arms.map((arm, i) => ({
      ...arm, amountIn: parts[i]!, bag: arm.kind === "bag" ? quotes.shift()! : null,
    }));
    return { strategyId: id, base: strategy.base, amountIn, arms, deadline: now() + QUOTE_LIFETIME };
  }

  /** `shares` is the part of each arm to take back, in basis points. One number closes all arms alike. */
  async quoteClose(user: string, id: number, shares: number | number[] = TOTAL_BPS, options?: QuoteOptions): Promise<CloseQuote> {
    const [strategy, raw] = await Promise.all([this.get(id), this.raw(user, id)]);
    if (!raw) throw new BagError("INVALID_INPUT", "There is no position in this strategy.");
    const list = typeof shares === "number" ? strategy.arms.map(() => shares) : shares;
    if (
      list.length !== strategy.arms.length || list.every((s) => s === 0) ||
      list.some((s) => !Number.isInteger(s) || s < 0 || s > TOTAL_BPS)
    ) {
      throw new BagError("INVALID_INPUT", "Give each arm a share between 0 and 10,000 basis points.");
    }

    const released = raw.holdings.map((held, i) => held.map((h) => (h * BigInt(list[i]!)) / BigInt(TOTAL_BPS)));
    const available = await this.available(user, strategy, released);
    // All sales run in one transaction, arm after arm, so they are priced together.
    const sales = strategy.arms.flatMap((arm, i) => (arm.kind === "lend" || released[i]!.every((p) => p === 0n) ? [] : available[i]!));
    const sold = new Map((await this.bags.quoteSwaps(
      sales.map(({ token, amount }) => (token === strategy.base || amount === 0n ? null : { tokenIn: token, tokenOut: strategy.base, amountIn: amount })),
      { ...DEFAULTS, ...options },
    )).map((leg, i) => [sales[i]!, leg]));
    const arms = await Promise.all(strategy.arms.map(async (arm, i) => {
      const portions = released[i]!;
      const none = { ...arm, legs: [], withdraw: 0n, expectedOut: 0n, minOut: 0n };
      if (arm.kind === "lend") {
        if (portions[0] === 0n) return { ...none, shareBps: 0 };
        const { shares: owned, reserve } = await this.lent(user, arm.pool, strategy.base, portions[0]!);
        const withdraw = (owned * reserve.data.b_rate) / RATE_ONE;
        if (withdraw === 0n) return { ...none, shareBps: 0 };
        return { ...none, shareBps: list[i]!, withdraw, expectedOut: withdraw, minOut: withdraw };
      }
      if (portions.every((p) => p === 0n)) return { ...none, shareBps: 0 };
      let kept = 0n;
      const legs = available[i]!.map((sale) => {
        if (sale.token === strategy.base) kept += sale.amount;
        return sold.get(sale) ?? null;
      });
      return {
        ...none, shareBps: list[i]!, legs,
        expectedOut: legs.reduce((t, l) => t + (l?.expectedOut ?? 0n), kept),
        minOut: legs.reduce((t, l) => t + (l?.minOut ?? 0n), kept),
      };
    }));
    if (arms.every((a) => a.shareBps === 0)) throw new BagError("INVALID_INPUT", "There is nothing left to take back.");
    return {
      strategyId: id, base: strategy.base, arms, deadline: now() + QUOTE_LIFETIME,
      expectedOut: arms.reduce((t, a) => t + a.expectedOut, 0n),
      minOut: arms.reduce((t, a) => t + a.minOut, 0n),
    };
  }

  // ---- Transactions ----

  /** Fills every arm in one transaction. Resolves to what each arm acquired. */
  async open(quote: OpenQuote, signer: Signer): Promise<TxResult<bigint[][]>> {
    checkDeadline(quote.deadline);
    const placeholder = this.bags.config.composer;
    const routes = quote.arms.map(({ bag }) =>
      xdr.ScVal.scvVec((bag?.positions ?? []).map(({ leg }) => encodeRoute(leg, placeholder))));
    const expected = quote.arms.map((arm): ExpectedArm =>
      arm.kind === "lend"
        ? { kind: "lend", pool: arm.pool, amount: arm.amountIn }
        : { kind: "buy", legs: present(arm.bag!.positions.map((p) => p.leg)) });
    return this.bags.invoke<bigint[][]>(
      signer, this.address, "open",
      [arg.address(signer.address), arg.u32(quote.strategyId), arg.i128(quote.amountIn), xdr.ScVal.scvVec(routes), arg.u64(quote.deadline)],
      (roots) => assertOnlyExpectedArms(roots, this.expected("open", signer, quote.base, expected)),
    );
  }

  /** Takes the quoted shares back in one transaction. Resolves to the base tokens received. */
  async close(quote: CloseQuote, signer: Signer): Promise<TxResult<bigint>> {
    checkDeadline(quote.deadline);
    // Every route must end in the base token, also for an asset with nothing left to sell.
    const bags = new Map<number, Bag>();
    await Promise.all(quote.arms.map(async (arm) => {
      if (arm.kind === "bag" && arm.shareBps > 0) bags.set(arm.bagId, await this.bags.getBag(arm.bagId));
    }));
    const placeholder = this.bags.config.composer;
    const exits = quote.arms.map((arm) => {
      const assets = arm.kind === "bag" ? bags.get(arm.bagId)?.assets ?? [] : [];
      return struct({
        share_bps: arg.u32(arm.shareBps),
        withdraw: arg.i128(arm.withdraw),
        routes: xdr.ScVal.scvVec(assets.map(({ token }, i) =>
          encodeRoute(arm.legs[i] ?? { venue: placeholder, path: [token, quote.base], amountIn: 0n, minOut: 0n }, placeholder))),
      });
    });
    const expected = quote.arms.flatMap((arm): ExpectedArm[] => {
      if (arm.shareBps === 0) return [];
      if (arm.kind === "lend") return [{ kind: "withdraw", pool: arm.pool, amount: arm.withdraw }];
      const legs = present(arm.legs);
      return legs.length ? [{ kind: "sell", legs }] : [];
    });
    return this.bags.invoke<bigint>(
      signer, this.address, "close",
      [arg.address(signer.address), arg.u32(quote.strategyId), xdr.ScVal.scvVec(exits), arg.u64(quote.deadline)],
      (roots) => assertOnlyExpectedArms(roots, this.expected("close", signer, quote.base, expected)),
    );
  }

  /** Publishes a strategy. It cannot be changed afterwards. */
  async create(name: string, base: string, arms: Arm[], signer: Signer): Promise<TxResult<number>> {
    if (arms.reduce((total, a) => total + a.weightBps, 0) !== TOTAL_BPS) {
      throw new BagError("INVALID_INPUT", "Weights must add up to 100%.");
    }
    const encoded = arms.map((arm) => struct({
      weight_bps: arg.u32(arm.weightBps),
      target: xdr.ScVal.scvVec(arm.kind === "bag"
        ? [xdr.ScVal.scvSymbol("Bag"), arg.u32(arm.bagId)]
        : [xdr.ScVal.scvSymbol("Lend"), arg.address(arm.pool)]),
    }));
    return this.bags.invoke<number>(
      signer, this.address, "create",
      [arg.address(signer.address), arg.string(name), arg.address(base), xdr.ScVal.scvVec(encoded)],
      (roots) => expectSingleCall(roots, this.address, "create"),
      "Strategy",
    );
  }

  // ---- Plumbing ----

  private expected(method: "open" | "close", signer: Signer, base: string, arms: ExpectedArm[]) {
    const { registry, composer } = this.bags.config;
    return { user: signer.address, strategies: this.address, registry, composer, base, method, arms };
  }

  private async raw(user: string, id: number): Promise<RawPosition | null> {
    return (await this.bags.read<RawPosition | null | undefined>(this.address, "position", arg.address(user), arg.u32(id))) ?? null;
  }

  private reserve(pool: string, token: string): Promise<RawReserve> {
    return this.bags.read<RawReserve>(pool, "get_reserve", arg.address(token));
  }

  /**
   * Caps each bag asset at what the wallet still holds. Arms are served in order, as
   * the contract does, because two bags can hold the same asset.
   */
  private async available(user: string, { base, arms }: Strategy, wanted: bigint[][]) {
    const bags = await Promise.all(arms.map((arm) => (arm.kind === "bag" ? this.bags.getBag(arm.bagId) : null)));
    const tokens = [...new Set(bags.flatMap((bag) => bag?.assets.map((a) => a.token) ?? []))].filter((t) => t !== base);
    const left = new Map(await Promise.all(tokens.map(async (t) => [t, await this.bags.balance(t, user)] as const)));
    return bags.map((bag, i) => (bag?.assets ?? []).map(({ token }, j) => {
      const want = wanted[i]![j]!;
      if (token === base) return { token, amount: want };
      const amount = min(want, left.get(token)!);
      left.set(token, left.get(token)! - amount);
      return { token, amount };
    }));
  }

  /** The user may have withdrawn in Blend directly, so never count more than is still there. */
  private async lent(user: string, pool: string, token: string, recorded: bigint) {
    const [reserve, positions] = await Promise.all([
      this.reserve(pool, token),
      this.bags.read<{ supply: Record<string, bigint> }>(pool, "get_positions", arg.address(user)),
    ]);
    return { reserve, shares: min(recorded, positions.supply[reserve.config.index] ?? 0n) };
  }

  /** Sale value now, including the price impact of selling all of it. */
  private async price(token: string, base: string, amount: bigint): Promise<bigint | null> {
    try {
      const quote = await this.bags.quoteSwap({ tokenIn: token, tokenOut: base, amountIn: amount }, { maxPriceImpactBps: TOTAL_BPS });
      return quote.expectedOut;
    } catch (error) {
      if (error instanceof BagError && error.code === "NO_ROUTE") return null;
      throw error;
    }
  }
}

/** Blend's three-slope interest model, less the share its backstop takes. */
export function lendingRate({ config, data }: RawReserve, backstopRate: number): number {
  const supplied = Number(data.b_supply) * Number(data.b_rate);
  if (supplied === 0) return 0;
  const used = (Number(data.d_supply) * Number(data.d_rate)) / supplied;
  const [target, base, one, two, three] = [config.util, config.r_base, config.r_one, config.r_two, config.r_three].map((v) => v / 1e7) as
    [number, number, number, number, number];
  const modifier = Number(data.ir_mod) / 1e7;
  const borrow =
    used <= target ? modifier * (base + (one * used) / target)
    : used <= 0.95 ? modifier * (base + one + (two * (used - target)) / (0.95 - target))
    : modifier * (base + one + two) + (three * (used - 0.95)) / 0.05;
  return borrow * used * (1 - backstopRate / 1e7);
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const present = (legs: (QuotedLeg | null)[]): Leg[] => legs.flatMap((l) => (l ? [l] : []));
const sum = (values: (bigint | null)[]): bigint | null =>
  values.reduce<bigint | null>((t, v) => (t === null || v === null ? null : t + v), 0n);
