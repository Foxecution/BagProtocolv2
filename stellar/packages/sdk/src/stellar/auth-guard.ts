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
