import type { Hex } from 'viem';
import { YIELD_TOP_UP_ABI } from './abi';
import type { YieldAuthorization } from './terms';

// -----------------------------------------------------------------------------
// Optional DCA keeper hook: when a run is due and the owner's wallet is short, turn just
// enough vault shares back into the input token. The keeper works the same without it.
//
// - Sends from ITS OWN gas-only key. The keeper's account nonces are allocated in a
//   write-ahead table, so sending from that account here would break its recovery.
// - Never throws. On any failure the keeper finds the balance still short and reports
//   FUNDING_SHORTAGE, exactly as for a wallet without yield.
// - Repeating a call is harmless: the contract pays only what is missing right now.
// -----------------------------------------------------------------------------

/** Same shape as the DCA keeper's `beforeRun` argument. */
export interface BeforeRunInput {
  authorizationId: Hex;
  owner: Hex;
  inputToken: Hex;
  amountPerRun: bigint;
  balance: bigint;
}

export interface SignedYieldAuthorization {
  authorization: YieldAuthorization;
  signature: Hex;
}

export interface YieldAuthorizationStore {
  /** The yield authorization the owner attached to this DCA authorization, if any. */
  find(dcaAuthorizationId: Hex): Promise<SignedYieldAuthorization | null>;
}

/** The few viem calls the hook needs (a PublicClient and a WalletClient satisfy them). */
export interface TopUpClients {
  publicClient: {
    simulateContract(args: any): Promise<{ request: any }>;
    waitForTransactionReceipt(args: { hash: Hex; timeout?: number }): Promise<{ status: 'success' | 'reverted' }>;
  };
  walletClient: { account?: { address: Hex }; writeContract(request: any): Promise<Hex> };
}

export type TopUpOutcome = { result: 'NO_AUTHORIZATION' | 'NOT_NEEDED' | 'MISMATCH' | 'TOPPED_UP' | 'FAILED'; detail?: string; hash?: Hex };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The contract's error name, or viem's short message; never the full error, which can contain the RPC URL. */
function reason(e: unknown): string {
  for (let x = e as any, i = 0; x && i < 10; x = x.cause, i++) if (x.data?.errorName) return String(x.data.errorName);
  const short = (e as { shortMessage?: unknown } | null)?.shortMessage;
  return typeof short === 'string' ? short.split('\n')[0].replace(/https?:\/\/\S+/g, '<url>') : 'unknown error';
}

export function createYieldBeforeRun(o: {
  clients: TopUpClients;
  topUp: Hex;
  store: YieldAuthorizationStore;
  receiptTimeoutMs?: number;
  onOutcome?: (input: BeforeRunInput, outcome: TopUpOutcome) => void;
}): (input: BeforeRunInput) => Promise<void> {
  const attempt = async (input: BeforeRunInput): Promise<TopUpOutcome> => {
    if (input.balance >= input.amountPerRun) return { result: 'NOT_NEEDED' };
    const entry = await o.store.find(input.authorizationId);
    if (!entry) return { result: 'NO_AUTHORIZATION' };
    const a = entry.authorization;
    if (!same(a.owner, input.owner) || !same(a.asset, input.inputToken)) return { result: 'MISMATCH', detail: 'owner or token differs from the DCA plan' };
    const { request } = await o.clients.publicClient.simulateContract({
      address: o.topUp,
      abi: YIELD_TOP_UP_ABI,
      functionName: 'topUp',
      args: [a, input.amountPerRun, entry.signature],
      account: o.clients.walletClient.account,
    });
    const hash = await o.clients.walletClient.writeContract(request);
    const receipt = await o.clients.publicClient.waitForTransactionReceipt({ hash, timeout: o.receiptTimeoutMs ?? 45_000 });
    return receipt.status === 'success' ? { result: 'TOPPED_UP', hash } : { result: 'FAILED', detail: 'transaction reverted', hash };
  };
  return async (input) => {
    let outcome: TopUpOutcome;
    try {
      outcome = await attempt(input);
    } catch (e) {
      outcome = { result: 'FAILED', detail: reason(e) };
    }
    try {
      o.onOutcome?.(input, outcome);
    } catch {
      /* a broken logger must not stop the keeper */
    }
  };
}
