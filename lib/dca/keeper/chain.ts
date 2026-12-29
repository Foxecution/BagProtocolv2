import { decodeErrorResult, encodeAbiParameters, keccak256, parseAbi, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from 'viem';
import {
  DCA_ADAPTER_ABI,
  DCA_V3_FEE_TIERS,
  DCA_EXECUTOR_ABI,
  type DcaAuthorization,
  type DcaReceiptClient,
  type DcaRunState,
  type dcaAuthorizationTypedData,
} from '../../../packages/bag-sdk/src/dca';

/** `execute` arguments, as the executor ABI takes them. */
export interface ExecuteCall {
  authorization: DcaAuthorization;
  run: { authorizationId: Hex; window: bigint; deadline: bigint; routes: Hex[]; minOutFloors: bigint[] };
  ownerSignature: Hex;
}

export interface PurchaseLog {
  window: bigint;
  executionIndex: bigint;
  hash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
}

export interface QuotedRoute {
  routeData: Hex;
  amountOut: bigint;
}

/** Finds the best route for one leg. One per venue: `v3RouteFinder`, or BAG's own composer engine. */
export interface RouteFinder {
  (tokenIn: Hex, tokenOut: Hex, amountIn: bigint): Promise<QuotedRoute | null>;
  /** Several swaps of one transaction, priced in the order they execute. Without it each is priced alone. */
  basket?: (swaps: RouteSwap[]) => Promise<(QuotedRoute | null)[]>;
}

export interface RouteSwap {
  tokenIn: Hex;
  tokenOut: Hex;
  amountIn: bigint;
}

/** Routes for swaps that execute one after the other in the same transaction. */
export const routeBasket = (routes: RouteFinder, swaps: RouteSwap[]): Promise<(QuotedRoute | null)[]> =>
  routes.basket ? routes.basket(swaps) : Promise.all(swaps.map((s) => routes(s.tokenIn, s.tokenOut, s.amountIn)));

/** Everything the keeper reads from or sends to the chain. One implementation per transport; tests can fake it. */
export interface KeeperChain {
  /** The keeper account that pays gas (null in PAPER mode: nothing can be sent). */
  readonly keeper: Hex | null;
  readonly receiptClient: DcaReceiptClient;
  /** EOA or ERC-1271 check of the owner's EIP-712 signature, through the chain. */
  verifyOwnerSignature(owner: Hex, typedData: ReturnType<typeof dcaAuthorizationTypedData>, signature: Hex): Promise<boolean>;
  head(): Promise<{ number: bigint; timestamp: bigint }>;
  getState(executor: Hex, owner: Hex, id: Hex): Promise<DcaRunState>;
  ownerFunds(auth: DcaAuthorization, executor: Hex): Promise<{ balance: bigint; allowance: bigint }>;
  keeperBalance(): Promise<bigint>;
  /** Keeper account nonce: mined (`latest`) and including the mempool (`pending`). */
  nonces(): Promise<{ latest: number; pending: number }>;
  gasPrice(): Promise<bigint>;
  /** `PurchaseExecuted` logs of one authorization since `fromBlock`. */
  purchases(executor: Hex, owner: Hex, id: Hex, fromBlock: bigint): Promise<PurchaseLog[]>;
  receipt(hash: Hex): Promise<{ status: 'success' | 'reverted'; blockNumber: bigint; blockHash: Hex } | null>;
  /** True while the node still holds this transaction unmined (pending or queued). */
  inMempool(hash: Hex): Promise<boolean>;
  blockHashAt(blockNumber: bigint): Promise<Hex | null>;
  /** The chain's `finalized` block, or null when the RPC does not serve that tag. */
  finalizedBlock(): Promise<bigint | null>;
  /** keccak256 of the runtime code at `address` ('0x' hashed when there is none). */
  codeHash(address: Hex): Promise<Hex>;
  /** The best route for one leg on the executor's venue, as the adapter's `routeData`; null when nothing can take it. */
  bestRoutes(swaps: RouteSwap[]): Promise<(QuotedRoute | null)[]>;
  /**
   * The minimum per asset the executor would enforce now (price ceilings and price feeds). `ok: false` when it would
   * refuse to price the run, e.g. a stale feed.
   */
  currentMinimums(executor: Hex, auth: DcaAuthorization): Promise<{ ok: true; minimums: bigint[] } | { ok: false; reason: string }>;
  simulateExecute(executor: Hex, call: ExecuteCall): Promise<{ ok: true; gas: bigint } | { ok: false; reason: string }>;
  /** Sends with an explicit legacy gas price (so a stuck transaction can be replaced with a higher one). */
  sendExecute(executor: Hex, call: ExecuteCall, nonce: number, gas: bigint, gasPrice: bigint): Promise<Hex>;
  /** 0-value transfer from the keeper to itself with `nonce`: frees a nonce whose purchase can no longer succeed. */
  sendCancel(nonce: number, gasPrice: bigint): Promise<Hex>;
}

export class KeeperRpcError extends Error {
  constructor(readonly operation: string) {
    super(`RPC read failed: ${operation}`);
    this.name = 'KeeperRpcError';
  }
}

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const QUOTER_V2 = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
const FACTORY = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const ERRORS_ABI = [...DCA_EXECUTOR_ABI, ...DCA_ADAPTER_ABI];

/** Decoded revert (executor or adapter error) when known; otherwise a short message. Never includes URLs or keys. */
export function revertReasonOf(e: unknown): string {
  for (let x: any = e; x; x = x.cause) {
    if (x?.data?.errorName) return `${x.data.errorName}(${(x.data.args ?? []).map(String).join(',')})`;
    if (typeof x?.reason === 'string') return x.reason;
    const raw = typeof x?.data === 'string' ? x.data : typeof x?.data?.data === 'string' ? x.data.data : null;
    if (raw && /^0x[0-9a-fA-F]{8,}$/.test(raw)) {
      try {
        const d = decodeErrorResult({ abi: ERRORS_ABI, data: raw as Hex });
        return `${d.errorName}(${(d.args ?? []).map(String).join(',')})`;
      } catch {
        return raw.slice(0, 10);
      }
    }
  }
  return String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).split('\n')[0].replace(/https?:\/\/\S+/g, '<url>').slice(0, 300);
}

const isRevert = (e: unknown) => {
  for (let x: any = e; x; x = x.cause) if (x?.name === 'ContractFunctionRevertedError' || x?.name === 'ExecutionRevertedError') return true;
  return false;
};

/** The network's gas price plus a quarter: a node may quote the bare base fee, and a transaction is refused once that rises. */
export const sendGasPrice = async (pc: Pick<PublicClient, 'getGasPrice'>): Promise<bigint> => ((await pc.getGasPrice()) * BigInt(125)) / BigInt(100);
/** What the network was asking when `sendGasPrice` was read: the price a transaction is expected to pay. */
export const networkGasPrice = (sendPrice: bigint): bigint => (sendPrice * BigInt(100)) / BigInt(125);

/** Best single Uniswap v3 pool by QuoterV2, for an executor whose adapter is UniswapV3ExactInAdapter. */
export function v3RouteFinder(pc: PublicClient<Transport, Chain | undefined>, venue: { quoter: Hex; v3Factory: Hex }): RouteFinder {
  const quote = async (tokenIn: Hex, tokenOut: Hex, amountIn: bigint, fee: number): Promise<bigint | null> => {
    let pool: string;
    try {
      pool = await pc.readContract({ address: venue.v3Factory, abi: FACTORY, functionName: 'getPool', args: [tokenIn, tokenOut, fee] });
    } catch {
      throw new KeeperRpcError('getPool');
    }
    if (/^0x0{40}$/i.test(pool)) return null;
    try {
      const { result } = await pc.simulateContract({ address: venue.quoter, abi: QUOTER_V2, functionName: 'quoteExactInputSingle', args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: BigInt(0) }] });
      return result[0];
    } catch (e) {
      if (isRevert(e)) return null; // no liquidity in range
      throw new KeeperRpcError('quote');
    }
  };
  return async (tokenIn, tokenOut, amountIn) => {
    let best: { fee: number; out: bigint } | null = null;
    for (const fee of DCA_V3_FEE_TIERS) {
      const out = await quote(tokenIn, tokenOut, amountIn, fee);
      if (out !== null && (!best || out > best.out)) best = { fee, out };
    }
    return best && { routeData: v3RouteData(best.fee), amountOut: best.out };
  };
}

/** UniswapV3ExactInAdapter's route: one fee tier. */
export const v3RouteData = (fee: number): Hex => encodeAbiParameters([{ type: 'uint256' }], [BigInt(fee)]);

/**
 * viem implementation. `walletClient` holds the KEEPER key only (never a user's); without it the chain is read-only
 * and `sendExecute` throws (PAPER mode). `logChunk` is the narrowest eth_getLogs range tried: a scan starts with the
 * whole range and halves it while the provider refuses (some refuse wide ranges).
 */
export function createViemKeeperChain(params: {
  publicClient: PublicClient<Transport, Chain | undefined>;
  walletClient?: WalletClient<Transport, Chain | undefined, Account> | null;
  routes: RouteFinder;
  logChunk?: bigint;
}): KeeperChain {
  const { publicClient: pc, walletClient: wc } = params;
  const chunk = params.logChunk ?? BigInt(10_000);
  const read = async <T>(operation: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch {
      throw new KeeperRpcError(operation);
    }
  };
  const args = (c: ExecuteCall) => [c.authorization, c.run, c.ownerSignature] as const;
  const account = wc?.account ?? null;
  // Simulations run as the keeper; in PAPER mode (no keeper) as the authorization's allowedCaller, so a
  // keeper-restricted authorization simulates exactly as its keeper would send it.
  const from = (c: ExecuteCall) => account ?? (/^0x0{40}$/i.test(c.authorization.allowedCaller) ? undefined : (c.authorization.allowedCaller as Hex));
  return {
    keeper: account?.address ?? null,
    receiptClient: pc as unknown as DcaReceiptClient,
    verifyOwnerSignature: (owner, typedData, signature) => read('verifyTypedData', () => pc.verifyTypedData({ address: owner, ...(typedData as any), signature })),
    head: () => read('getBlock', async () => {
      const b = await pc.getBlock({ blockTag: 'latest' });
      return { number: b.number!, timestamp: b.timestamp };
    }),
    getState: (executor, owner, id) =>
      read('getState', async () => {
        const s = (await pc.readContract({ address: executor, abi: DCA_EXECUTOR_ABI, functionName: 'getState', args: [owner, id] })) as any;
        return { runs: Number(s.runs), spent: s.spent, lastWindow: BigInt(s.lastWindow), lastRunAt: BigInt(s.lastRunAt), revoked: s.revoked };
      }),
    ownerFunds: (auth, executor) =>
      read('ownerFunds', async () => ({
        balance: (await pc.readContract({ address: auth.inputToken, abi: ERC20, functionName: 'balanceOf', args: [auth.owner] })) as bigint,
        allowance: (await pc.readContract({ address: auth.inputToken, abi: ERC20, functionName: 'allowance', args: [auth.owner, executor] })) as bigint,
      })),
    keeperBalance: () => read('getBalance', async () => (account ? pc.getBalance({ address: account.address }) : BigInt(0))),
    nonces: () =>
      read('getTransactionCount', async () => {
        if (!account) return { latest: 0, pending: 0 };
        return {
          latest: await pc.getTransactionCount({ address: account.address, blockTag: 'latest' }),
          pending: await pc.getTransactionCount({ address: account.address, blockTag: 'pending' }),
        };
      }),
    gasPrice: () => read('getGasPrice', () => sendGasPrice(pc)),
    purchases: (executor, owner, id, fromBlock) =>
      read('getLogs', async () => {
        const head = await pc.getBlockNumber({ cacheTime: 0 }); // never a cached head: a just-mined purchase must be found
        const out = [];
        let width = head - fromBlock + BigInt(1);
        for (let from = fromBlock; from <= head; ) {
          const to = from + width - BigInt(1) < head ? from + width - BigInt(1) : head;
          let logs: any[];
          try {
            logs = await pc.getContractEvents({ address: executor, abi: DCA_EXECUTOR_ABI, eventName: 'PurchaseExecuted', args: { owner, authorizationId: id }, fromBlock: from, toBlock: to });
          } catch (e) {
            if (width <= chunk) throw e;
            width = width / BigInt(4) > chunk ? width / BigInt(4) : chunk;
            continue;
          }
          for (const l of logs) out.push({ window: l.args.window as bigint, executionIndex: l.args.executionIndex as bigint, hash: l.transactionHash as Hex, blockNumber: l.blockNumber as bigint, blockHash: l.blockHash as Hex });
          from = to + BigInt(1);
        }
        return out;
      }),
    receipt: async (hash) => {
      try {
        const r = await pc.getTransactionReceipt({ hash });
        return { status: r.status, blockNumber: r.blockNumber, blockHash: r.blockHash };
      } catch (e) {
        if ((e as Error)?.name === 'TransactionReceiptNotFoundError') return null;
        throw new KeeperRpcError('getTransactionReceipt');
      }
    },
    inMempool: async (hash) => {
      try {
        const tx = await pc.getTransaction({ hash });
        return tx.blockNumber === null || tx.blockNumber === undefined;
      } catch (e) {
        if ((e as Error)?.name === 'TransactionNotFoundError') return false;
        throw new KeeperRpcError('getTransaction');
      }
    },
    blockHashAt: (n) => read('getBlock', async () => (await pc.getBlock({ blockNumber: n })).hash ?? null),
    finalizedBlock: async () => {
      try {
        return (await pc.getBlock({ blockTag: 'finalized' })).number ?? null;
      } catch {
        return null;
      }
    },
    codeHash: (address) => read('getCode', async () => keccak256((await pc.getCode({ address })) ?? '0x')),
    bestRoutes: (swaps) => routeBasket(params.routes, swaps),
    currentMinimums: async (executor, auth) => {
      try {
        return { ok: true, minimums: [...((await pc.readContract({ address: executor, abi: DCA_EXECUTOR_ABI, functionName: 'currentMinimums', args: [auth as any] })) as readonly bigint[])] };
      } catch (e) {
        if (isRevert(e)) return { ok: false, reason: revertReasonOf(e) };
        throw new KeeperRpcError('currentMinimums');
      }
    },
    simulateExecute: async (executor, call) => {
      try {
        await pc.simulateContract({ account: from(call), address: executor, abi: DCA_EXECUTOR_ABI, functionName: 'execute', args: args(call) as any });
        const gas = await pc.estimateContractGas({ account: from(call), address: executor, abi: DCA_EXECUTOR_ABI, functionName: 'execute', args: args(call) as any } as any);
        return { ok: true, gas };
      } catch (e) {
        if (!isRevert(e) && ['HttpRequestError', 'TimeoutError', 'WebSocketRequestError'].some((n) => { for (let x: any = e; x; x = x.cause) if (x?.name === n) return true; return false; })) throw new KeeperRpcError('simulate execute');
        return { ok: false, reason: revertReasonOf(e) };
      }
    },
    sendExecute: async (executor, call, nonce, gas, gasPrice) => {
      if (!wc || !account) throw new Error('sendExecute: no keeper wallet (PAPER mode)');
      return wc.writeContract({ account, chain: wc.chain ?? null, address: executor, abi: DCA_EXECUTOR_ABI, functionName: 'execute', args: args(call) as any, nonce, gas, gasPrice } as any);
    },
    sendCancel: async (nonce, gasPrice) => {
      if (!wc || !account) throw new Error('sendCancel: no keeper wallet (PAPER mode)');
      return wc.sendTransaction({ account, chain: wc.chain ?? null, to: account.address, value: BigInt(0), nonce, gas: BigInt(21_000), gasPrice } as any);
    },
  };
}
