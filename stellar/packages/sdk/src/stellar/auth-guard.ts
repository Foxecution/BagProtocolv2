import type { ExecuteInvocation, InvocationTree } from "./sdk-types.js";
import { BagError, type Leg } from "../types.js";

export interface ExpectedPurchase {
  user: string;
  composer: string;
  legs: readonly Leg[];
  /** Set when the call goes through the registry's buy_bag. */
  registry?: string;
}

/**
 * Checks what the user is about to authorize before the wallet sees it.
 *
 * On Stellar one signature covers a whole tree of calls, so a compromised venue
 * or RPC server could slip an extra transfer into it. This accepts exactly:
 * [buy_bag >] compose > one swap per leg > one transfer of that leg's input.
 */
export function assertOnlyExpectedTransfers(roots: readonly InvocationTree[], expected: ExpectedPurchase): void {
  if (roots.length !== 1) refuse(`expected one authorization, got ${roots.length}`);
  let node = roots[0]!;
  if (expected.registry) {
    expectCall(node, expected.registry, "buy_bag", expected.user);
    node = onlyChild(node);
  }
  checkCompose(node, expected);
}

/** compose > one swap per leg > one transfer of that leg's input. */
function checkCompose(node: InvocationTree, expected: Pick<ExpectedPurchase, "user" | "composer" | "legs">): void {
  expectCall(node, expected.composer, "compose", expected.user);
  if (node.invocations.length !== expected.legs.length) {
    refuse(`expected ${expected.legs.length} swaps, got ${node.invocations.length}`);
  }
  expected.legs.forEach((leg, i) => {
    const swap = node.invocations[i]!;
    const call = asCall(swap);
    if (call.source !== leg.venue || call.function !== "swap_exact_tokens_for_tokens") {
      refuse(`swap ${i + 1} calls ${call.function} on ${call.source}`);
    }
    const transferNode = onlyChild(swap);
    const transfer = asCall(transferNode);
    const [from, , amount] = transfer.args;
    if (
      transfer.source !== leg.path[0] ||
      transfer.function !== "transfer" ||
      from !== expected.user ||
      amount !== leg.amountIn ||
      transferNode.invocations.length !== 0
    ) {
      refuse(`swap ${i + 1} asks for ${transfer.function} of ${String(amount)} from ${transfer.source}`);
    }
  });
}

/** What one arm of a strategy may do when it is opened or closed. */
export type ExpectedArm =
  | { kind: "buy"; legs: readonly Leg[] }
  | { kind: "sell"; legs: readonly Leg[] }
  | { kind: "lend"; pool: string; amount: bigint }
  | { kind: "withdraw"; pool: string; amount: bigint };

export interface ExpectedStrategyCall {
  user: string;
  strategies: string;
  registry: string;
  composer: string;
  /** Token paid in when opening and paid out when closing. */
  base: string;
  method: "open" | "close";
  arms: readonly ExpectedArm[];
}

/**
 * The same check for a strategy: every arm does exactly what was quoted, in order,
 * and lending only moves the user's own money to and from the user's own position.
 */
export function assertOnlyExpectedArms(roots: readonly InvocationTree[], expected: ExpectedStrategyCall): void {
  if (roots.length !== 1) refuse(`expected one authorization, got ${roots.length}`);
  const root = roots[0]!;
  const { user, registry, composer, base } = expected;
  expectCall(root, expected.strategies, expected.method, user);
  if (root.invocations.length !== expected.arms.length) {
    refuse(`expected ${expected.arms.length} arms, got ${root.invocations.length}`);
  }
  expected.arms.forEach((arm, i) => {
    const node = root.invocations[i]!;
    if (arm.kind === "buy") {
      expectCall(node, registry, "buy_bag", user);
      return checkCompose(onlyChild(node), { user, composer, legs: arm.legs });
    }
    if (arm.kind === "sell") return checkCompose(node, { user, composer, legs: arm.legs });

    expectCall(node, arm.pool, "submit", user);
    const [, spender, to, requests] = asCall(node).args as [string, string, string, unknown];
    const [request, ...more] = (Array.isArray(requests) ? requests : []) as Record<string, unknown>[];
    const type = arm.kind === "lend" ? 0 : 1;
    if (
      spender !== user || to !== user || !request || more.length !== 0 ||
      request.address !== base || request.amount !== arm.amount || request.request_type !== type
    ) {
      refuse(`the lending pool is asked for something other than to ${arm.kind} the quoted amount`);
    }
    if (arm.kind === "withdraw") {
      if (node.invocations.length !== 0) refuse("a withdrawal asks for a payment");
      return;
    }
    const transferNode = onlyChild(node);
    const transfer = asCall(transferNode);
    const [from, receiver, amount] = transfer.args;
    if (
      transfer.source !== base || transfer.function !== "transfer" || from !== user ||
      receiver !== arm.pool || amount !== arm.amount || transferNode.invocations.length !== 0
    ) {
      refuse(`lending asks for ${transfer.function} of ${String(amount)} from ${transfer.source}`);
    }
  });
}

export interface ExpectedPlanCall {
  user: string;
  contract: string;
  method: string;
  /** The call's first argument: the owner when creating, the plan's id when cancelling. */
  first: unknown;
  /** Per token, the most this contract may be allowed to spend afterwards. */
  approvals: ReadonlyMap<string, bigint>;
}

/** An automatic plan may only set allowances for its own contract, one per token and none above its limit. */
export function assertOnlyExpectedApprovals(roots: readonly InvocationTree[], expected: ExpectedPlanCall): void {
  if (roots.length !== 1) refuse(`expected one authorization, got ${roots.length}`);
  const root = asCall(roots[0]!);
  if (root.source !== expected.contract || root.function !== expected.method || root.args[0] !== expected.first) {
    refuse(`unexpected call to ${root.function} on ${root.source}`);
  }
  const seen = new Set<string>();
  for (const node of roots[0]!.invocations) {
    const approve = asCall(node);
    const [owner, spender, amount] = approve.args;
    const limit = expected.approvals.get(approve.source);
    if (
      approve.function !== "approve" || owner !== expected.user || spender !== expected.contract || limit === undefined ||
      typeof amount !== "bigint" || amount > limit || seen.has(approve.source) || node.invocations.length !== 0
    ) {
      refuse(`${expected.method} asks for ${approve.function} of ${String(amount)} on ${approve.source}`);
    }
    seen.add(approve.source);
  }
}

function expectCall(node: InvocationTree, contract: string, fn: string, user: string): void {
  const call = asCall(node);
  if (call.source !== contract || call.function !== fn || call.args[0] !== user) {
    refuse(`unexpected call to ${call.function} on ${call.source}`);
  }
}

function onlyChild(node: InvocationTree): InvocationTree {
  if (node.invocations.length !== 1) refuse(`expected one nested call, got ${node.invocations.length}`);
  return node.invocations[0]!;
}

function asCall(node: InvocationTree): ExecuteInvocation {
  if (node.type !== "execute") refuse("it would create a contract");
  return node.args as ExecuteInvocation;
}

function refuse(reason: string): never {
  throw new BagError("UNSAFE_AUTHORIZATION", `Refusing to sign: ${reason}.`);
}
