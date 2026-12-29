import { parseAbi, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from 'viem';
import {
  planRebalance,
  REBALANCE_EXECUTOR_ABI,
  rebalanceAuthorizationId,
  rebalancePosition,
  rebalancePrice,
  rebalanceRunDue,
  rebalanceWorth,
  type RebalanceAuthorization,
  type RebalanceDeployment,
  type RebalancePosition,
  type RebalanceRunState,
} from '../../packages/bag-sdk/src/rebalance';
import { DCA_ADAPTER_ABI } from '../../packages/bag-sdk/src/dca';
import { KeeperRpcError, revertReasonOf, routeBasket, networkGasPrice, sendGasPrice, type QuotedRoute, type RouteFinder } from '../dca/keeper/chain';

// -----------------------------------------------------------------------------
// One look at one automatic rebalance: is a run allowed now, has the position
// drifted enough, what would it cost (price impact, pool fees AND network fee)
// against what it corrects. Only when it is worth it is one transaction sent.
//
// Stateless on purpose. The executor's own counters decide whether a run is
// allowed (one per cooldown), so a lost database, a restart or two keepers can
// waste gas but never rebalance twice.
// -----------------------------------------------------------------------------

export type RebalanceState =
  | 'SCHEDULED'
  | 'COOLDOWN'
  | 'ON_TARGET'
  | 'NOT_WORTH_IT'
  | 'NO_ROUTE'
  | 'PRICE_UNAVAILABLE'
  | 'ALLOWANCE'
  | 'GAS_SHORTAGE'
  | 'BUSY'
  | 'SIMULATION_REVERTED'
  | 'READY'
  | 'SENT'
  | 'FAILED'
  | 'COMPLETED'
  | 'EXPIRED'
  | 'REVOKED';

export const REBALANCE_TERMINAL: readonly RebalanceState[] = ['COMPLETED', 'EXPIRED', 'REVOKED'];

export interface RebalanceTrade {
  assetIndex: bigint;
  amount: bigint;
  minOut: bigint;
  route: Hex;
}

export interface RebalanceRun {
  authorizationId: Hex;
  deadline: bigint;
  sells: RebalanceTrade[];
  buys: RebalanceTrade[];
}

export interface RebalanceStep {
  state: RebalanceState;
  detail: string | null;
  /** Seconds until the next useful look. */
  waitSeconds: number;
  hash?: Hex;
  /** The run a READY step would send. */
  run?: RebalanceRun;
}

export interface RebalanceKeeperOptions {
  publicClient: PublicClient<Transport, Chain | undefined>;
  /** Null: look and simulate only. */
  walletClient?: WalletClient<Transport, Chain | undefined, Account> | null;
  routes: RouteFinder;
  /** USD (18 decimals) of one native coin, to weigh the network fee. Null when unknown: nothing is sent then. */
  nativeUsd: () => Promise<bigint | null>;
  /** The most one run may cost in gas (wei). */
  maxRunCostWei?: bigint | null;
  slippageBps?: number;
  /** Gaps below this (USD, 18 decimals) are left alone. Default 1 USD. */
  minTradeUsd?: bigint;
  deadlineSeconds?: bigint;
  receiptTimeoutMs?: number;
  /** Told the hash right after sending, before waiting for the receipt. */
  onSent?: (hash: Hex, run: RebalanceRun) => Promise<void>;
  /** Seconds between looks at a position that is on target or not worth it. Default 15 min. */
  lookSeconds?: number;
}

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const FEED = parseAbi(['function decimals() view returns (uint8)', 'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);
const ABI = [...REBALANCE_EXECUTOR_ABI, ...DCA_ADAPTER_ABI];
const BPS = BigInt(10_000);
const E18 = BigInt(10) ** BigInt(18);
const usd = (x: bigint) => `$${(Number(x / BigInt(10) ** BigInt(14)) / 10_000).toFixed(2)}`;

const read = async <T>(operation: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch {
    throw new KeeperRpcError(operation);
  }
};

/** Public nodes sit behind a balancer: `now` may come from one that is some blocks behind the feed's answer. The executor itself allows nothing from the future. */
const NODE_LAG = BigInt(60);

/** Chainlink prices by the executor's rules, or null when one is stale or invalid. */
export async function feedPrices(pc: PublicClient<Transport, Chain | undefined>, feeds: readonly Hex[], maxAgeSeconds: number, now: bigint): Promise<bigint[] | null> {
  const answers = await read('price feeds', () =>
    Promise.all(
      feeds.map(async (address) => {
        const [decimals, round] = await Promise.all([
          pc.readContract({ address, abi: FEED, functionName: 'decimals' }),
          pc.readContract({ address, abi: FEED, functionName: 'latestRoundData' }),
        ]);
        return { decimals: Number(decimals), answer: round[1], updatedAt: round[3] };
      }),
    ),
  );
  if (answers.some((a) => a.answer <= BigInt(0) || a.updatedAt > now + NODE_LAG || now - a.updatedAt > BigInt(maxAgeSeconds))) return null;
  return answers.map((a) => rebalancePrice(a.answer, a.decimals));
}

export async function rebalanceState(pc: PublicClient<Transport, Chain | undefined>, auth: RebalanceAuthorization, deployment: RebalanceDeployment): Promise<RebalanceRunState> {
  const id = rebalanceAuthorizationId(auth, deployment);
  const s = await read('getState', () => pc.readContract({ address: deployment.executor, abi: REBALANCE_EXECUTOR_ABI, functionName: 'getState', args: [auth.owner, id] }));
  return { runs: Number(s.runs), lastRunAt: BigInt(s.lastRunAt), revoked: s.revoked, soldUsd: s.soldUsd };
}

/** The run worth sending now, or why there is none. */
export async function prepareRebalance(auth: RebalanceAuthorization, ownerSignature: Hex, deployment: RebalanceDeployment, o: RebalanceKeeperOptions, sender: Hex): Promise<RebalanceStep & { gas?: bigint; gasPrice?: bigint }> {
  const pc = o.publicClient;
  const look = o.lookSeconds ?? 900;
  const t = (await read('getBlock', () => pc.getBlock({ blockTag: 'latest' }))).timestamp;
  const st = await rebalanceState(pc, auth, deployment);
  const due = rebalanceRunDue(auth.limits, st, t);
  if (due.state !== 'DUE') return { state: due.state, detail: null, waitSeconds: due.nextDueAt === null ? 86_400 : Math.max(1, Number(due.nextDueAt - t)) };

  const prices = await feedPrices(pc, auth.assets.map((a) => a.priceFeed), auth.limits.maxAgeSeconds, t);
  if (!prices) return { state: 'PRICE_UNAVAILABLE', detail: 'a price feed has no recent answer', waitSeconds: look };
  const wallet = await read('balances', () =>
    Promise.all(
      auth.assets.map(async (a) => ({
        balance: await pc.readContract({ address: a.asset, abi: ERC20, functionName: 'balanceOf', args: [auth.owner] }),
        allowance: await pc.readContract({ address: a.asset, abi: ERC20, functionName: 'allowance', args: [auth.owner, deployment.executor] }),
      })),
    ),
  );
  const balances = wallet.map((w) => w.balance);
  const before = rebalancePosition(auth.assets, balances, prices);
  if (before.nav === BigInt(0) || before.maxDriftBps < BigInt(auth.limits.minDriftBps)) {
    return { state: 'ON_TARGET', detail: `drift ${before.maxDriftBps} bps, starts at ${auth.limits.minDriftBps}`, waitSeconds: look };
  }
  const left = auth.limits.maxTotalUsd - st.soldUsd;
  const plan = planRebalance(auth.assets, before, prices, left < auth.limits.maxPerRunUsd ? left : auth.limits.maxPerRunUsd, o.minTradeUsd ?? E18);
  if (!plan) return { state: 'ON_TARGET', detail: 'what is off target is too small to trade', waitSeconds: look };
  const short = plan.sells.find((s) => wallet[s.assetIndex].allowance < s.amount);
  if (short) return { state: 'ALLOWANCE', detail: `${auth.assets[short.assetIndex].symbol} is not approved for this amount`, waitSeconds: look };

  // Route everything, then value the position as it would be.
  const slip = BigInt(o.slippageBps ?? 100);
  const trade = (x: { assetIndex: number; amount: bigint }, q: QuotedRoute): RebalanceTrade => ({ assetIndex: BigInt(x.assetIndex), amount: x.amount, minOut: (q.amountOut * (BPS - slip)) / BPS || BigInt(1), route: q.routeData });
  const after = [...balances];
  const sold = await routeBasket(o.routes, plan.sells.map((s) => ({ tokenIn: auth.assets[s.assetIndex].asset, tokenOut: auth.hubToken, amountIn: s.amount })));
  const missing = (i: number) => ({ state: 'NO_ROUTE' as const, detail: `${auth.assets[i].symbol}: no pool can take this trade`, waitSeconds: look });
  const noSale = sold.findIndex((q) => !q);
  if (noSale >= 0) return missing(plan.sells[noSale].assetIndex);
  const proceeds = sold.reduce((sum, q) => sum + q!.amountOut, BigInt(0));
  let rest = proceeds;
  const spends = plan.buys.map((b, i) => {
    const spend = i === plan.buys.length - 1 ? rest : (proceeds * b.amount) / BPS;
    rest -= spend;
    return spend;
  });
  const bought = await routeBasket(o.routes, plan.buys.map((b, i) => ({ tokenIn: auth.hubToken, tokenOut: auth.assets[b.assetIndex].asset, amountIn: spends[i] })));
  const noBuy = bought.findIndex((q) => !q);
  if (noBuy >= 0) return missing(plan.buys[noBuy].assetIndex);
  plan.sells.forEach((s) => (after[s.assetIndex] -= s.amount));
  plan.buys.forEach((b, i) => (after[b.assetIndex] += bought[i]!.amountOut));
  const expected = rebalancePosition(auth.assets, after, prices);
  const notWorth = (extra: bigint) => tooDear(before, expected, extra, auth.limits.maxCostBps);
  const dear = notWorth(BigInt(0));
  if (dear) return { state: 'NOT_WORTH_IT', detail: dear, waitSeconds: look };

  const run: RebalanceRun = {
    authorizationId: rebalanceAuthorizationId(auth, deployment),
    deadline: t + (o.deadlineSeconds ?? BigInt(300)),
    sells: plan.sells.map((s, i) => trade(s, sold[i]!)),
    // The proceeds may land up to the slippage lower than quoted, and the purchases with them.
    buys: plan.buys.map((b, i) => ({ ...trade(b, bought[i]!), minOut: (bought[i]!.amountOut * (BPS - slip) * (BPS - slip)) / (BPS * BPS) || BigInt(1) })),
  };
  let used: bigint;
  try {
    used = await pc.estimateContractGas({ account: sender, address: deployment.executor, abi: ABI, functionName: 'execute', args: [auth, run, ownerSignature] } as never);
  } catch (e) {
    return { state: 'SIMULATION_REVERTED', detail: revertReasonOf(e), waitSeconds: look };
  }
  // Room for a pool or the network's price moving before it is included; what is not used is not paid.
  const gas = (used * BigInt(130)) / BigInt(100);
  const gasPrice = await read('getGasPrice', () => sendGasPrice(pc));
  const wei = gas * gasPrice;
  if (o.maxRunCostWei != null && wei > o.maxRunCostWei) return { state: 'NOT_WORTH_IT', detail: `network fee up to ${wei} wei, limit ${o.maxRunCostWei}`, waitSeconds: look };
  const native = await o.nativeUsd();
  if (native === null) return { state: 'PRICE_UNAVAILABLE', detail: 'the network fee cannot be valued', waitSeconds: look };
  const withGas = notWorth((used * networkGasPrice(gasPrice) * native) / E18);
  if (withGas) return { state: 'NOT_WORTH_IT', detail: `${withGas}, network fee included`, waitSeconds: look };
  return { state: 'READY', detail: `sells ${usd(before.misplaced)} at most`, waitSeconds: look, run, gas, gasPrice };
}

function tooDear(before: RebalancePosition, after: RebalancePosition, extra: bigint, maxCostBps: number): string | null {
  const w = rebalanceWorth(before, after, extra);
  if (w.costBps !== null && w.costBps <= BigInt(maxCostBps)) return null;
  return `would cost ${usd(w.costUsd)} to correct ${usd(w.correctedUsd)}`;
}

/** Prepares and, with a wallet, sends one run and waits for it. Never sends while the account has another transaction in flight. */
export async function stepRebalance(auth: RebalanceAuthorization, ownerSignature: Hex, deployment: RebalanceDeployment, o: RebalanceKeeperOptions): Promise<RebalanceStep> {
  const account = o.walletClient?.account;
  const p = await prepareRebalance(auth, ownerSignature, deployment, o, account?.address ?? auth.allowedCaller);
  if (p.state !== 'READY' || !o.walletClient || !account) return p;
  const pc = o.publicClient;
  const [latest, pending, funds] = await read('keeper account', () =>
    Promise.all([
      pc.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      pc.getTransactionCount({ address: account.address, blockTag: 'pending' }),
      pc.getBalance({ address: account.address }),
    ]),
  );
  if (pending > latest) return { state: 'BUSY', detail: 'another transaction of the bot is in flight', waitSeconds: 60 };
  if (funds < p.gas! * p.gasPrice!) return { state: 'GAS_SHORTAGE', detail: `the bot has ${funds} wei, needs about ${p.gas! * p.gasPrice!}`, waitSeconds: 900 };
  let hash: Hex;
  try {
    hash = await o.walletClient.writeContract({
      account, chain: o.walletClient.chain ?? null, address: deployment.executor, abi: ABI, functionName: 'execute',
      args: [auth, p.run!, ownerSignature], nonce: latest, gas: p.gas, gasPrice: p.gasPrice,
    } as never);
  } catch (e) {
    return { state: 'FAILED', detail: revertReasonOf(e), waitSeconds: 300 };
  }
  await o.onSent?.(hash, p.run!);
  try {
    const receipt = await pc.waitForTransactionReceipt({ hash, timeout: o.receiptTimeoutMs ?? 15_000 });
    if (receipt.status !== 'success') return { state: 'FAILED', detail: 'the transaction reverted; nothing moved', waitSeconds: 300, hash };
  } catch {
    // Unknown for now: the executor's counters say next time whether it ran.
  }
  return { state: 'SENT', detail: null, waitSeconds: 60, hash };
}
