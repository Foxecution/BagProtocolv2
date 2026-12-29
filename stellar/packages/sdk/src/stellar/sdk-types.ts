import type { buildInvocationTree } from "@stellar/stellar-sdk";

export type InvocationTree = ReturnType<typeof buildInvocationTree>;
export type ExecuteInvocation = Extract<InvocationTree["args"], { function: string }>;
