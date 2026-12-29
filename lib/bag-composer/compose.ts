import { encodeFunctionData, erc20Abi, getAddress, zeroAddress, type Hex, type PublicClient } from 'viem';
import extraPools from '@/data/bag-composer-pools.json';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import type {
  ComposerPurchaseRequest,
  ComposerPurchaseResult,
  ComposerRebalanceRequest,
  ComposerSettlementRedeemRequest,
  ComposerSkippedInput,
  ComposerSweepInput,
  ComposerSweepRequest,
  RebalanceShape,
} from '@/lib/blockchain/lifi-composer-adapter';
import { packFeeRateAndDeadline } from '@/lib/blockchain/redeem-settlement-eip712';
import { BAG_CHAINS } from '@/lib/config/chains';
import { BAG_COMPOSER_ABI, type Hop } from './abi';
import { COMPOSER_VENUES, isOwnComposerChain, ownComposerAddress, type OwnComposerChain } from './config';
import { BagComposerPriceImpactError, BagComposerRouteError } from './errors';
import { createRouteQuoter } from './quoter';
import { findRoutes, type ExtraPool, type RoutePlan, type RouteSearch, type SwapRequest } from './router';
import { referenceImpactBps } from './reference-price';

// -----------------------------------------------------------------------------
// The four things LI.FI Composer did for BAG, built by BAG: a purchase, a sale,
// a rebalance and a fee-settled sale, each as one transaction to BagComposer.
// Same requests and results as lib/blockchain/lifi-composer-adapter.ts, which
// hands over to these functions on a chain whose BagComposer is configured, so
// accounting, verification and the wallet code are the same for both.
//
// Signs and sends nothing.
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
const BPS = BigInt(10000);
/** A higher cost than this is refused until the buyer accepts it. The limit LI.FI Composer applied. */
export const DEFAULT_MAX_PRICE_IMPACT_BPS = 500;
/** Longer than any purchase or sale intent lives; the contract refuses the transaction afterwards. */
export const TRANSACTION_TTL_SECONDS = 30 * 60;

export interface ComposeDeps {
  client: PublicClient;
  search: RouteSearch;
  composer: Hex;
  now: () => number;
  referenceImpactBps: typeof referenceImpactBps;
}

function depsFor(chain: string): ComposeDeps & { chain: OwnComposerChain } {
  const composer = ownComposerAddress(chain);
  if (!composer || !isOwnComposerChain(chain)) throw new Error(`BAG's own composer is not configured on ${chain}.`);
  const client = getChainPublicClient(chain);
  return { chain, client, composer, search: routeSearch(chain, client), now: Date.now, referenceImpactBps };
}

export function routeSearch(chain: OwnComposerChain, client: Pick<PublicClient, 'call'>): RouteSearch {
  const venues = COMPOSER_VENUES[chain];
  return { chain, venues, quote: createRouteQuoter(client, venues), extraPools: (extraPools as Record<OwnComposerChain, ExtraPool[]>)[chain] };
}

interface PlannedSwap extends SwapRequest {
  symbol: string;
  /** Output port this swap reports under, as LI.FI's flows name them. */
  port: string;
  plan: RoutePlan;
}

const isNative = (address: string) => address.toLowerCase() === zeroAddress;
/** Routes run on WETH; the contract wraps and unwraps ETH at the edges. */
const routed = (address: string, weth: Hex): Hex => (isNative(address) ? weth : getAddress(address));
const withSlippage = (amount: bigint, slippageBps: number) => (amount * BigInt(10000 - slippageBps)) / BPS;

interface WantedSwap {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  symbol: string;
  port: string;
}

/** Finds every route and refuses the whole transaction if one is missing or costs too much. */
async function planSwaps(deps: ComposeDeps, wanted: WantedSwap[], maxImpactBps: number, search = deps.search): Promise<{ swaps: PlannedSwap[]; impactBps: number }> {
  const { weth } = deps.search.venues;
  const requests = wanted.map((w) => ({ tokenIn: routed(w.tokenIn, weth), tokenOut: routed(w.tokenOut, weth), amountIn: w.amountIn }));
  const plans = await findRoutes(search, requests);
  const missing = wanted.flatMap((w, index) => (plans[index] ? [] : [{ index, symbol: w.symbol }]));
  if (missing.length > 0) throw new BagComposerRouteError(missing);
  const swaps = wanted.map((w, i) => ({ ...w, ...requests[i], plan: plans[i]! }));

  // The worst single swap decides, never an average a big swap could hide a bad one in.
  const references = await Promise.all(swaps.map((s) => deps.referenceImpactBps(deps.client, deps.search.chain, s, s.plan.amountOut)));
  const costs = swaps.map((s, i) => Math.max(s.plan.costBps, references[i] ?? 0));
  const impactBps = Math.max(...costs);
  if (impactBps > maxImpactBps) throw new BagComposerPriceImpactError(impactBps, maxImpactBps, swaps[costs.indexOf(impactBps)].symbol);
  return { swaps, impactBps };
}

const legsOf = (s: PlannedSwap, slippageBps: number, original: { tokenIn: string; tokenOut: string }) =>
  s.plan.parts.map((p) => ({
    tokenIn: isNative(original.tokenIn) ? zeroAddress : s.tokenIn,
    amountIn: p.amountIn,
    tokenOut: isNative(original.tokenOut) ? zeroAddress : s.tokenOut,
    minOut: enforceable(withSlippage(p.amountOut, slippageBps), s.symbol),
    hops: p.hops,
  }));

/** The contract refuses a swap without a minimum; say which token is too small instead. */
function enforceable(minOut: bigint, symbol: string): bigint {
  if (minOut <= ZERO) throw new BagComposerRouteError([{ index: -1, symbol }], 'the amount is too small to swap');
  return minOut;
}

type Outputs = ComposerPurchaseResult['outputs'];

function outputPort(token: string, expected: bigint, minimum: bigint): Outputs[string] {
  return {
    resource: isNative(token) ? { kind: 'native' } : { kind: 'erc20', token },
    amount: { estimate: { value: expected }, minimum: { value: minimum } },
  } as unknown as Outputs[string];
}

const sum = (values: bigint[]) => values.reduce((a, b) => a + b, ZERO);

/** Exact approvals still missing for what the transaction pulls from the wallet. */
async function missingApprovals(deps: ComposeDeps, owner: string, spends: { token: string; amount: bigint }[]) {
  const totals = new Map<string, bigint>();
  for (const s of spends) if (!isNative(s.token)) totals.set(getAddress(s.token), (totals.get(getAddress(s.token)) ?? ZERO) + s.amount);
  const needed = await Promise.all(
    [...totals].map(async ([token, amount]) => {
      const allowance = await deps.client.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'allowance', args: [owner as Hex, deps.composer] });
      return allowance >= amount ? null : { token, spender: deps.composer as string, amountRaw: amount.toString() };
    })
  );
  return needed.filter((a) => a !== null);
}

async function result(
  deps: ComposeDeps,
  input: { owner: string; data: Hex; value?: bigint; spends: { token: string; amount: bigint }[]; outputs: Outputs; impactBps: number }
): Promise<ComposerPurchaseResult> {
  return {
    transactionRequest: { to: deps.composer, data: input.data, value: (input.value ?? ZERO).toString(), chainId: BAG_CHAINS[deps.search.chain].chainId },
    // The account that calls a settlement contract: BagComposer itself, for every user.
    userProxy: deps.composer,
    approvals: await missingApprovals(deps, input.owner, input.spends),
    outputs: input.outputs,
    gasLimitRaw: null,
    priceImpact: { inputValueUsd: null, outputValueUsd: null, impactBps: input.impactBps, unpricedInputs: [], unpricedOutputs: [] },
    fees: [],
  };
}

const deadlineOf = (deps: ComposeDeps) => BigInt(Math.floor(deps.now() / 1000) + TRANSACTION_TTL_SECONDS);

/** `amount` by whole-bps weights; the last share takes the rounding remainder, as the contract does. */
export function splitByBps(amount: bigint, weights: readonly number[]): bigint[] {
  if (weights.length === 0 || weights.some((w) => !Number.isInteger(w) || w <= 0) || weights.reduce((a, b) => a + b, 0) !== 10000) {
    throw new Error('Weights must be positive whole bps that sum to exactly 10000.');
  }
  const parts = weights.map((w) => (amount * BigInt(w)) / BPS);
  parts[parts.length - 1] = amount - sum(parts.slice(0, -1));
  return parts;
}

export async function composePurchase(request: ComposerPurchaseRequest, deps: ComposeDeps = depsFor(request.chain)): Promise<ComposerPurchaseResult> {
  const total = BigInt(request.inputAmountRaw);
  const amounts = splitByBps(total, request.legs.map((l) => l.weightBps));
  const { swaps, impactBps } = await planSwaps(
    deps,
    request.legs.map((l, i) => ({ tokenIn: request.inputTokenAddress, tokenOut: l.address, amountIn: amounts[i], symbol: l.symbol, port: `swap_${i}.amountOut` })),
    request.maxPriceImpactBps ?? DEFAULT_MAX_PRICE_IMPACT_BPS
  );
  const built = swaps.map((s, i) => legsOf(s, request.slippageBps, { tokenIn: request.inputTokenAddress, tokenOut: request.legs[i].address }));
  return result(deps, {
    owner: request.signerAddress,
    data: encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [built.flat(), deadlineOf(deps)] }),
    value: isNative(request.inputTokenAddress) ? total : ZERO,
    spends: [{ token: request.inputTokenAddress, amount: total }],
    outputs: Object.fromEntries(swaps.map((s, i) => [s.port, outputPort(request.legs[i].address, s.plan.amountOut, sum(built[i].map((l) => l.minOut)))])),
    impactBps,
  });
}

export async function composeSweep(
  request: ComposerSweepRequest,
  deps: ComposeDeps = depsFor(request.chain)
): Promise<ComposerPurchaseResult & { kept: ComposerSweepInput[] }> {
  const output = request.nativeOutput ? zeroAddress : request.outputTokenAddress;
  assertInputs(request.inputs, request.nativeOutput ? null : output);
  const plan = (inputs: ComposerSweepInput[]) =>
    planSwaps(
      deps,
      inputs.map((x, i) => ({ tokenIn: x.address, tokenOut: output, amountIn: BigInt(x.amountRaw), symbol: x.symbol, port: `sweep_${i}.amountOut` })),
      request.maxPriceImpactBps ?? DEFAULT_MAX_PRICE_IMPACT_BPS
    );
  // WETH sold for ETH needs no pool and would have no route: refused by name like any other dead route.
  let kept = request.inputs;
  let skipped: ComposerSkippedInput[] | undefined;
  let planned: Awaited<ReturnType<typeof planSwaps>>;
  try {
    planned = await plan(kept);
  } catch (err) {
    if (!request.skipUnroutable || !(err instanceof BagComposerRouteError)) throw err;
    const dead = new Set(err.missing.map((m) => m.index));
    kept = request.inputs.filter((_, i) => !dead.has(i));
    if (kept.length === 0 || kept.length === request.inputs.length) throw err;
    skipped = request.inputs.flatMap((x, index) => (dead.has(index) ? [{ index, address: x.address, symbol: x.symbol, reason: 'no pool can take this trade' }] : []));
    planned = await plan(kept);
  }
  const built = planned.swaps.map((s, i) => legsOf(s, request.slippageBps, { tokenIn: kept[i].address, tokenOut: output }));
  const compiled = await result(deps, {
    owner: request.signerAddress,
    data: encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [built.flat(), deadlineOf(deps)] }),
    spends: kept.map((x) => ({ token: x.address, amount: BigInt(x.amountRaw) })),
    outputs: Object.fromEntries(planned.swaps.map((s, i) => [s.port, outputPort(output, s.plan.amountOut, sum(built[i].map((l) => l.minOut)))])),
    impactBps: planned.impactBps,
  });
  return { ...compiled, kept, ...(skipped ? { skipped } : {}) };
}

export async function composeRebalance(
  request: ComposerRebalanceRequest,
  shape: RebalanceShape,
  deps: ComposeDeps = depsFor(request.chain)
): Promise<ComposerPurchaseResult & { shape: RebalanceShape }> {
  const maxImpact = request.maxPriceImpactBps ?? DEFAULT_MAX_PRICE_IMPACT_BPS;
  const spends = request.sells.map((s) => ({ token: s.address, amount: BigInt(s.amountRaw) }));
  const weights = request.buys.map((b) => b.weightBps);

  if (shape !== 'HUB') {
    // One token on one side: straight swaps, no stop in the stablecoin.
    const wanted: WantedSwap[] =
      shape === 'ONE_SELL'
        ? splitByBps(spends[0].amount, weights).map((amountIn, j) => ({ tokenIn: spends[0].token, tokenOut: request.buys[j].address, amountIn, symbol: request.buys[j].symbol, port: `rb_buy_${j}.amountOut` }))
        : request.sells.map((s, i) => ({ tokenIn: s.address, tokenOut: request.buys[0].address, amountIn: spends[i].amount, symbol: s.symbol, port: `rb_sell_${i}.amountOut` }));
    const { swaps, impactBps } = await planSwaps(deps, wanted, maxImpact);
    const built = swaps.map((s, i) => legsOf(s, request.slippageBps, wanted[i]));
    const compiled = await result(deps, {
      owner: request.signerAddress,
      data: encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [built.flat(), deadlineOf(deps)] }),
      spends,
      outputs: Object.fromEntries(swaps.map((s, i) => [s.port, outputPort(s.tokenOut, s.plan.amountOut, sum(built[i].map((l) => l.minOut)))])),
      impactBps,
    });
    return { ...compiled, shape };
  }

  const hub = getAddress(request.hubTokenAddress);
  const sold = await planSwaps(
    deps,
    request.sells.map((s, i) => ({ tokenIn: s.address, tokenOut: hub, amountIn: spends[i].amount, symbol: s.symbol, port: `rb_sell_${i}.amountOut` })),
    maxImpact
  );
  const sells = sold.swaps.map((s) => legsOf(s, request.slippageBps, { tokenIn: s.tokenIn, tokenOut: hub }));
  const proceeds = sum(sold.swaps.map((s) => s.plan.amountOut));
  const bought = await planSwaps(
    deps,
    splitByBps(proceeds, weights).map((amountIn, j) => ({ tokenIn: hub, tokenOut: request.buys[j].address, amountIn, symbol: request.buys[j].symbol, port: `rb_buy_${j}.amountOut` })),
    maxImpact,
    // The contract splits the proceeds by whole-bps weights, so each buy takes one route.
    { ...deps.search, maxParts: 1 }
  );
  // The sales may pay up to the slippage less, which shrinks every buy before its own slippage applies.
  const buyMinimum = (s: PlannedSwap) => enforceable(withSlippage(withSlippage(s.plan.amountOut, request.slippageBps), request.slippageBps), s.symbol);
  const shares = bought.swaps.map((s, j) => ({ bps: BigInt(weights[j]), tokenOut: s.tokenOut, minOut: buyMinimum(s), hops: s.plan.parts[0].hops as Hop[] }));
  const outputs: Outputs = {
    ...Object.fromEntries(sold.swaps.map((s, i) => [s.port, outputPort(hub, s.plan.amountOut, sum(sells[i].map((l) => l.minOut)))])),
    ...Object.fromEntries(bought.swaps.map((s, j) => [s.port, outputPort(s.tokenOut, s.plan.amountOut, shares[j].minOut)])),
  };
  const compiled = await result(deps, {
    owner: request.signerAddress,
    data: encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'rebalance', args: [sells.flat(), hub, shares, deadlineOf(deps)] }),
    spends,
    outputs,
    impactBps: Math.max(sold.impactBps, bought.impactBps),
  });
  return { ...compiled, shape };
}

export async function composeSettlementRedeem(request: ComposerSettlementRedeemRequest, deps: ComposeDeps = depsFor(request.chain)): Promise<ComposerPurchaseResult> {
  const output = getAddress(request.outputTokenAddress);
  assertInputs(request.inputs, null);
  if (request.settle.user.toLowerCase() !== request.signerAddress.toLowerCase()) throw new Error('A settlement can only be sent by the user it pays.');
  const isOutput = (x: ComposerSweepInput) => x.address.toLowerCase() === output.toLowerCase();
  const toSwap = request.inputs.flatMap((x, i) => (isOutput(x) ? [] : [{ x, i }]));
  const planned =
    toSwap.length > 0
      ? await planSwaps(
          deps,
          toSwap.map(({ x, i }) => ({ tokenIn: x.address, tokenOut: output, amountIn: BigInt(x.amountRaw), symbol: x.symbol, port: `sweep_${i}.amountOut` })),
          DEFAULT_MAX_PRICE_IMPACT_BPS
        )
      : { swaps: [], impactBps: 0 };
  const built = planned.swaps.map((s) => legsOf(s, request.slippageBps, { tokenIn: s.tokenIn, tokenOut: output }));
  // What is already in the output token is handed to the settlement contract as it is.
  const kept = request.inputs.filter(isOutput).map((x) => ({ tokenIn: output, amountIn: BigInt(x.amountRaw), tokenOut: output, minOut: BigInt(x.amountRaw), hops: [] as Hop[] }));
  const s = request.settle;
  return result(deps, {
    owner: request.signerAddress,
    data: encodeFunctionData({
      abi: BAG_COMPOSER_ABI,
      functionName: 'sellAndSettle',
      args: [
        [...built.flat(), ...kept],
        getAddress(request.settlementAddress),
        {
          redemptionId: s.redemptionId,
          creator: s.creator,
          rootCreator: s.rootCreator,
          contextHash: s.contextHash,
          consumedBasis: s.consumedBasis,
          lossCarry: s.lossCarry,
          minUserProceeds: s.minUserProceeds,
          feeRateAndDeadline: packFeeRateAndDeadline(s.feeRateBps, s.deadline),
          r: s.r,
          vs: s.vs,
        },
        deadlineOf(deps),
      ],
    }),
    spends: request.inputs.map((x) => ({ token: x.address, amount: BigInt(x.amountRaw) })),
    outputs: Object.fromEntries(planned.swaps.map((p, i) => [p.port, outputPort(output, p.plan.amountOut, sum(built[i].map((l) => l.minOut)))])),
    impactBps: planned.impactBps,
  });
}

export interface UnsellableToken {
  index: number;
  symbol: string;
  reason: string;
}

/** Above any slippage BAG uses: an output that rounds to nothing here cannot carry an on-chain minimum. */
const SLIPPAGE_CHECK_BPS = 1000;
/** Kept clear of the limit, so a small move before the sale is built does not turn a sellable token into a refusal. */
const LIMIT_MARGIN_BPS = 50;

/**
 * Which of these tokens cannot be sold into `output` now within `maxPriceImpactBps`. A sale is one transaction, so
 * one dead token would otherwise keep its owner from selling all the others: the caller leaves these out instead.
 */
export async function findUnsellable(
  chain: string,
  inputs: readonly ComposerSweepInput[],
  output: string,
  maxPriceImpactBps: number,
  deps: ComposeDeps = depsFor(chain)
): Promise<UnsellableToken[]> {
  const { weth } = deps.search.venues;
  const swaps = inputs.map((x) => ({ tokenIn: routed(x.address, weth), tokenOut: routed(output, weth), amountIn: BigInt(x.amountRaw) }));
  const plans = await findRoutes(deps.search, swaps);
  const references = await Promise.all(plans.map((p, i) => (p ? deps.referenceImpactBps(deps.client, deps.search.chain, swaps[i], p.amountOut) : null)));
  return inputs.flatMap(({ symbol }, index) => {
    const plan = plans[index];
    if (!plan) return [{ index, symbol, reason: 'no pool can take it' }];
    if (plan.parts.some((p) => withSlippage(p.amountOut, SLIPPAGE_CHECK_BPS) <= ZERO)) return [{ index, symbol, reason: 'the amount is too small to swap' }];
    const cost = Math.max(plan.costBps, references[index] ?? 0);
    return cost > maxPriceImpactBps - LIMIT_MARGIN_BPS ? [{ index, symbol, reason: `selling it now would lose about ${(cost / 100).toFixed(1)}%` }] : [];
  });
}

/** A quote for one same-chain swap, for previews and the "can this be bought at all" check. Null when no pool can take it. */
export async function quoteOwnSwap(
  chain: string,
  tokenIn: string,
  tokenOut: string,
  amountRaw: string,
  deps: ComposeDeps = depsFor(chain)
): Promise<{ amountOut: bigint; costBps: number; route: string; outputDecimals: number } | null> {
  const { weth, factories } = deps.search.venues;
  const [plan] = await findRoutes(deps.search, [{ tokenIn: routed(tokenIn, weth), tokenOut: routed(tokenOut, weth), amountIn: BigInt(amountRaw) }]);
  if (!plan) return null;
  const outputDecimals = isNative(tokenOut) ? 18 : Number(await deps.client.readContract({ address: getAddress(tokenOut), abi: erc20Abi, functionName: 'decimals' }));
  const used = new Set(plan.parts.flatMap((p) => p.hops.map((h) => factories[h.venue]?.name ?? 'uniswap-v4')));
  return { amountOut: plan.amountOut, costBps: plan.costBps, route: [...used].join('+'), outputDecimals };
}

function assertInputs(inputs: ComposerSweepInput[], output: string | null): void {
  const seen = new Set<string>();
  for (const x of inputs) {
    const address = x.address.toLowerCase();
    if (output !== null && address === output.toLowerCase()) throw new Error(`${x.symbol} is the output token; it cannot also be sold.`);
    if (seen.has(address)) throw new Error(`${x.symbol} is listed twice.`);
    if (!/^\d+$/.test(x.amountRaw) || BigInt(x.amountRaw) <= ZERO) throw new Error(`${x.symbol}: amount must be a positive integer.`);
    seen.add(address);
  }
}
