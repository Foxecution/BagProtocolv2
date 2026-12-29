import { xdr } from "@stellar/stellar-sdk";
import { BagError, type Leg, type QuotedLeg, type QuoteOptions, type Signer } from "../types.js";
import { assertOnlyExpectedApprovals } from "./auth-guard.js";
import { QUOTE_LIFETIME, arg, encodeRoute, expectSingleCall, now, struct, type Bag, type BagClient, type TxResult } from "./client.js";

const BPS = 10_000n;
const DAY = 86_400;
/** Runs share no wallet confirmation, so a little more room for a moving price. */
const DEFAULTS: QuoteOptions = { slippageBps: 100 };

/** Buy a bag with `amount`, `runs` times, at most once per `period` seconds. */
export interface DcaTerms {
  bagId: number;
  tokenIn: string;
  amount: bigint;
  runs: number;
  period: number;
  /** Unix seconds. */
  expiresAt: number;
  /** The only account besides the owner that may start a run. */
  keeper: string;
  /** What one purchase buys at signing, per asset. */
  reference: bigint[];
  /** No asset may cost more than this above its reference price. */
  maxAboveBps: number;
  /** 0 buys by time. Otherwise only while the bag is at least this much cheaper than at signing. */
  dropBps: number;
}

/** Bring a bag back to its weights when that is worth its cost. */
export interface RebalanceTerms {
  bagId: number;
  /** The token a rebalance passes through. */
  hub: string;
  oracle: string;
  keeper: string;
  /** Per asset, what the wallet holds that is not part of this position. Never touched. */
  reserves: bigint[];
  /** Per asset, the most that may ever be sold. */
  budgets: bigint[];
  /** The most one run may sell, in the oracle's units. */
  maxPerRun: bigint;
  maxRuns: number;
  cooldown: number;
  expiresAt: number;
  /** A run needs an asset at least this far from its weight. */
  minDriftBps: number;
  /** The value a run may lose, as a share of the value it puts back in place. */
  maxCostBps: number;
  /** Seconds a price may be old. */
  maxAge: number;
}

export type Plan = {
  id: number;
  owner: string;
  createdAt: number;
  runs: number;
  /** 0 before the first run. */
  lastRunAt: number;
  /** Taken from the wallet so far: one entry for buying, one per asset for rebalancing. */
  used: bigint[];
  cancelled: boolean;
} & ({ kind: "dca"; terms: DcaTerms } | { kind: "rebalance"; terms: RebalanceTerms });

/** A rebalanced position. Values are in the oracle's units. */
export interface Position {
  held: bigint[];
  values: bigint[];
  /** Value above (or below, if negative) each asset's weight. */
  gaps: bigint[];
  total: bigint;
  misplaced: bigint;
  driftBps: number;
}

export interface Trade {
  asset: number;
  /** Units to sell, or for a purchase its share of the proceeds in basis points. */
  amount: bigint;
}

/** Why the contract did not run a plan. Nothing moved. */
export const REFUSALS = [
  "PlanNotFound", "BadTerms", "BadDuration", "TooManyPlans", "NotAllowed", "Cancelled", "Expired", "Finished",
  "TooEarly", "BadTrade", "PriceNotReached", "PriceUnavailable", "OnTarget", "NotWorthIt", "OverLimit",
] as const;
export type Refusal = (typeof REFUSALS)[number];

export type RunResult =
  | { id: number; status: "done"; hash: string }
  /** Nothing to do now: too early, not cheap enough, on target, or not worth its cost. */
  | { id: number; status: "waiting"; reason: string }
  | { id: number; status: "failed"; reason: string };

type Raw = Record<string, unknown>;

/** Automatic buying and rebalancing. The money stays in the owner's wallet until each run. */
export class AutopilotClient {
  constructor(readonly bags: BagClient, readonly address: string) {}

  // ---- Reading ----

  async count(): Promise<number> {
    return Number(await this.bags.read<bigint>(this.address, "count"));
  }

  async get(id: number): Promise<Plan> {
    return decodePlan(await this.bags.read<Raw>(this.address, "get_plan", arg.u64(id)));
  }

  /** An owner's plans that may still run, and those that ended since the last one was created. */
  async plansOf(owner: string): Promise<Plan[]> {
    return (await this.bags.read<Raw[]>(this.address, "plans_of", arg.address(owner))).map(decodePlan);
  }

  /** The position as the contract judges it now. */
  async position(id: number): Promise<Position> {
    const raw = await this.bags.read<Raw>(this.address, "check", arg.u64(id));
    return { ...(raw as unknown as Position), driftBps: Number(raw.drift_bps) };
  }

  // ---- Creating ----

  /** Fills in today's prices as the reference. Show the result to the user, then pass it to `createDca`. */
  async prepareDca(
    want: Omit<DcaTerms, "reference" | "expiresAt" | "maxAboveBps" | "dropBps"> &
      Partial<Pick<DcaTerms, "expiresAt" | "maxAboveBps" | "dropBps">>,
  ): Promise<DcaTerms> {
    const quote = await this.bags.quoteBag(want.bagId, want.tokenIn, want.amount, DEFAULTS);
    return {
      maxAboveBps: 1_000,
      dropBps: 0,
      // The first purchase may come right away, so `runs` periods are enough.
      expiresAt: now() + want.runs * want.period,
      ...want,
      reference: quote.positions.map((p) => p.leg?.expectedOut ?? p.amountIn),
    };
  }

  /** One signature: the plan, and an allowance for its whole budget. Resolves to the plan's id. */
  async createDca(terms: DcaTerms, signer: Signer): Promise<TxResult<number>> {
    const [bag, parts] = await Promise.all([this.bags.getBag(terms.bagId), this.split(terms.bagId, terms.amount)]);
    const own = parts.filter((_, i) => bag.assets[i]!.token === terms.tokenIn).reduce((a, b) => a + b, 0n);
    const budgets = new Map([[terms.tokenIn, (terms.amount - own) * BigInt(terms.runs)]]);
    return this.create("create_dca", encodeDca(terms), terms.expiresAt, budgets, signer);
  }

  /** The same for rebalancing, with one allowance per asset. */
  async createRebalance(terms: RebalanceTerms, signer: Signer): Promise<TxResult<number>> {
    const bag = await this.bags.getBag(terms.bagId);
    const budgets = new Map(bag.assets.map((a, i) => [a.token, terms.budgets[i] ?? 0n] as const).filter(([, b]) => b > 0n));
    return this.create("create_rebalance", encodeRebalance(terms), terms.expiresAt, budgets, signer);
  }

  /** Ends a plan for good and takes back what is left of its allowance. */
  async cancel(id: number, signer: Signer): Promise<TxResult<void>> {
    const plan = await this.get(id);
    const tokens = plan.kind === "dca"
      ? [plan.terms.tokenIn]
      : (await this.bags.getBag(plan.terms.bagId)).assets.map((a) => a.token);
    // Cancelling may only lower an allowance.
    const approvals = await this.allowances(signer.address, tokens);
    return this.bags.invoke<void>(signer, this.address, "cancel", [arg.u64(id)], (roots) =>
      assertOnlyExpectedApprovals(roots, { user: signer.address, contract: this.address, method: "cancel", first: BigInt(id), approvals }));
  }

  // ---- Running, by the keeper or the owner ----

  /** Makes a purchase now. The contract refuses if it is too early or outside the plan's limits. */
  async buy(id: number, signer: Signer, plan?: Plan): Promise<TxResult<bigint[]>> {
    const { kind, terms } = plan ?? (await this.get(id));
    if (kind !== "dca") throw new BagError("INVALID_INPUT", "This plan does not buy.");
    const quote = await this.bags.quoteBag(terms.bagId, terms.tokenIn, terms.amount, DEFAULTS);
    const legs = quote.positions.map((p) => p.leg);
    return this.run(signer, "buy", id, [xdr.ScVal.scvVec(legs.map((l) => encodeRoute(l, this.address)))], legs);
  }

  /** Rebalances now. The contract refuses if the bag is on target or the run costs too much. */
  async rebalance(id: number, signer: Signer, known?: Plan): Promise<TxResult<bigint[]>> {
    const plan = known ?? (await this.get(id));
    if (plan.kind !== "rebalance") throw new BagError("INVALID_INPUT", "This plan does not rebalance.");
    const { terms } = plan;
    const [bag, position] = await Promise.all([this.bags.getBag(terms.bagId), this.position(id)]);
    const { sells, buys } = planTrades(position, plan.used, terms);
    if (!sells.length || !buys.length) throw new BagError("SIMULATION_FAILED", "There is nothing to rebalance.");

    const swap = (tokenIn: string, tokenOut: string, amountIn: bigint) => (tokenIn === tokenOut ? null : { tokenIn, tokenOut, amountIn });
    const sales = await this.bags.quoteSwaps(sells.map((s) => swap(bag.assets[s.asset]!.token, terms.hub, s.amount)), DEFAULTS);
    const proceeds = sales.reduce((sum, leg, i) => sum + (leg?.expectedOut ?? sells[i]!.amount), 0n);
    const purchases = await this.bags.quoteSwaps(
      buys.map((b) => swap(terms.hub, bag.assets[b.asset]!.token, (proceeds * b.amount) / BPS)), DEFAULTS,
    );
    const trades = (list: Trade[], legs: (QuotedLeg | null)[]) =>
      xdr.ScVal.scvVec(list.map((t, i) => struct({
        asset: arg.u32(t.asset), amount: arg.i128(t.amount), route: encodeRoute(legs[i]!, this.address),
      })));
    return this.run(signer, "rebalance", id, [trades(sells, sales), trades(buys, purchases)], [...sales, ...purchases]);
  }

  /**
   * One pass of the bot: every plan that names `signer` as its keeper and is due.
   * Running it twice at once is harmless, because the contract keeps the pace.
   */
  async runDue(signer: Signer, stop: () => boolean = () => false): Promise<RunResult[]> {
    const results: RunResult[] = [];
    const total = await this.count();
    for (let id = 0; id < total && !stop(); id++) {
      try {
        const plan = await this.get(id);
        if (plan.terms.keeper !== signer.address || waitingFor(plan, now())) continue;
        const { hash } = await (plan.kind === "dca" ? this.buy(id, signer, plan) : this.rebalance(id, signer, plan));
        results.push({ id, status: "done", hash });
      } catch (error) {
        const refusal = this.refusal(error);
        const waiting = refusal === "PriceNotReached" || refusal === "OnTarget" || refusal === "NotWorthIt" || refusal === "TooEarly";
        const reason = refusal ?? (error instanceof Error ? error.message.split("\n")[0]! : String(error));
        results.push({ id, status: waiting ? "waiting" : "failed", reason });
      }
    }
    return results;
  }

  /** The contract's own reason for a failed simulation, or null when something else failed. */
  refusal(error: unknown): Refusal | null {
    // Tokens and exchanges use the same numbers, so it must be this contract that refused.
    const by = error instanceof BagError ? error.refusedBy : undefined;
    return by?.contract === this.address ? REFUSALS[by.code - 1] ?? null : null;
  }

  // ---- Plumbing ----

  private split(bagId: number, amount: bigint): Promise<bigint[]> {
    return this.bags.read<bigint[]>(this.bags.config.registry, "split", arg.u32(bagId), arg.i128(amount));
  }

  private async allowances(owner: string, tokens: string[]): Promise<Map<string, bigint>> {
    return new Map(await Promise.all(tokens.map(async (t) =>
      [t, await this.bags.read<bigint>(t, "allowance", arg.address(owner), arg.address(this.address))] as const)));
  }

  private async create(method: string, terms: xdr.ScVal, expiresAt: number, budgets: Map<string, bigint>, signer: Signer): Promise<TxResult<number>> {
    // Plans that spend the same token share one allowance, so this plan's budget comes on top.
    const approvals = await this.allowances(signer.address, [...budgets.keys()]);
    for (const [token, budget] of budgets) approvals.set(token, approvals.get(token)! + budget);
    // Fixed before signing, because the signature covers it and a wallet can stay open for many ledgers.
    const until = await this.bags.read<number>(this.address, "allowance_end", arg.u64(expiresAt));
    const args = [arg.address(signer.address), terms, arg.u32(until)];
    const { hash, value } = await this.bags.invoke<bigint>(signer, this.address, method, args, (roots) =>
      assertOnlyExpectedApprovals(roots, { user: signer.address, contract: this.address, method, first: signer.address, approvals }), "Plan");
    return { hash, value: Number(value) };
  }

  private async run(signer: Signer, method: string, id: number, trades: xdr.ScVal[], legs: (Leg | null)[]): Promise<TxResult<bigint[]>> {
    const pools = await Promise.all(legs.flatMap((l) => (l ? [this.bags.firstPool(l.venue, l.path)] : [])));
    const args = [arg.u64(id), arg.address(signer.address), ...trades, arg.path(pools), arg.u64(now() + QUOTE_LIFETIME)];
    // The one starting a run only says so. It never signs for a transfer.
    return this.bags.invoke<bigint[]>(signer, this.address, method, args, (roots) => expectSingleCall(roots, this.address, method));
  }
}

/** Why a plan cannot run at `time` (Unix seconds), judged without prices. Null when it is due. */
export function waitingFor(plan: Plan, time: number): Refusal | null {
  const { terms } = plan;
  if (plan.cancelled) return "Cancelled";
  if (time >= terms.expiresAt) return "Expired";
  if (plan.runs >= (plan.kind === "dca" ? plan.terms.runs : plan.terms.maxRuns)) return "Finished";
  return time < nextRunAt(plan) ? "TooEarly" : null;
}

/** The earliest time of the next run, in Unix seconds. */
export function nextRunAt(plan: Plan): number {
  if (plan.runs === 0) return plan.createdAt;
  if (plan.kind === "rebalance") return plan.lastRunAt + plan.terms.cooldown;
  const { period } = plan.terms;
  return plan.createdAt + (Math.floor((plan.lastRunAt - plan.createdAt) / period) + 1) * period;
}

/** Sells what is above its weight and buys what is below it, within the plan's limits. */
export function planTrades(
  { held, values, gaps }: Position, used: readonly bigint[], { budgets, maxPerRun }: Pick<RebalanceTerms, "budgets" | "maxPerRun">,
): { sells: Trade[]; buys: Trade[] } {
  const above = gaps.reduce((sum, g) => sum + (g > 0n ? g : 0n), 0n);
  const below = gaps.reduce((sum, g) => sum + (g < 0n ? -g : 0n), 0n);
  const sells = gaps.flatMap((gap, asset): Trade[] => {
    if (gap <= 0n) return [];
    const value = above > maxPerRun ? (gap * maxPerRun) / above : gap;
    const amount = min((held[asset]! * value) / values[asset]!, budgets[asset]! - used[asset]!);
    return amount > 0n ? [{ asset, amount }] : [];
  });
  const buys = gaps.flatMap((gap, asset): Trade[] => {
    const amount = gap < 0n ? (-gap * BPS) / below : 0n;
    return amount > 0n ? [{ asset, amount }] : [];
  });
  // The shares must add up to exactly 100%.
  if (buys.length) buys[0]!.amount += BPS - buys.reduce((sum, b) => sum + b.amount, 0n);
  return { sells, buys };
}

/** Sensible limits for a position the wallet holds now. Everything can be changed before signing. */
export function defaultRebalanceTerms(
  bag: Bag, holdings: readonly bigint[], base: Pick<RebalanceTerms, "hub" | "oracle" | "keeper" | "maxPerRun">,
): RebalanceTerms {
  return {
    ...base,
    bagId: bag.id,
    reserves: bag.assets.map(() => 0n),
    budgets: [...holdings],
    maxRuns: 12,
    cooldown: 7 * DAY,
    expiresAt: now() + 90 * DAY,
    minDriftBps: 500,
    maxCostBps: 200,
    maxAge: 3_600,
  };
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const amounts = (list: readonly bigint[]) => xdr.ScVal.scvVec(list.map(arg.i128));

const encodeDca = (t: DcaTerms): xdr.ScVal => struct({
  bag_id: arg.u32(t.bagId), token_in: arg.address(t.tokenIn), amount: arg.i128(t.amount), runs: arg.u32(t.runs),
  period: arg.u64(t.period), expires_at: arg.u64(t.expiresAt), keeper: arg.address(t.keeper),
  reference: amounts(t.reference), max_above_bps: arg.u32(t.maxAboveBps), drop_bps: arg.u32(t.dropBps),
});

const encodeRebalance = (t: RebalanceTerms): xdr.ScVal => struct({
  bag_id: arg.u32(t.bagId), hub: arg.address(t.hub), oracle: arg.address(t.oracle), keeper: arg.address(t.keeper),
  reserves: amounts(t.reserves), budgets: amounts(t.budgets), max_per_run: arg.i128(t.maxPerRun),
  max_runs: arg.u32(t.maxRuns), cooldown: arg.u64(t.cooldown), expires_at: arg.u64(t.expiresAt),
  min_drift_bps: arg.u32(t.minDriftBps), max_cost_bps: arg.u32(t.maxCostBps), max_age: arg.u64(t.maxAge),
});

/** Contract structs have snake_case names and 64-bit times; the SDK uses camelCase and numbers. */
function decodePlan(raw: Raw): Plan {
  const [kind, terms] = raw.terms as [string, Raw];
  const times = ["period", "expires_at", "cooldown", "max_age"];
  const camel = Object.fromEntries(Object.entries(terms).map(([key, value]) =>
    [key.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), times.includes(key) ? Number(value) : value]));
  return {
    id: Number(raw.id), owner: raw.owner as string, createdAt: Number(raw.created_at), runs: raw.runs as number,
    lastRunAt: Number(raw.last_run_at), used: raw.used as bigint[], cancelled: raw.cancelled as boolean,
    kind: kind === "Dca" ? "dca" : "rebalance", terms: camel,
  } as unknown as Plan;
}
