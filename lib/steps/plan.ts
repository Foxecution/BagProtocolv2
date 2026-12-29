import { encodeFunctionData, erc20Abi, getAddress, zeroAddress, type Hex } from 'viem';
import { TRANSACTION_TTL_SECONDS, DEFAULT_MAX_PRICE_IMPACT_BPS, enforceable, planSwaps, splitByBps, withSlippage, type ComposeDeps } from '../bag-composer/compose';
import type { Hop } from '../bag-composer/abi';
import type { QuoteRoutes, RouteQuery } from '../bag-composer/quoter';
import { ERC4626_ABI } from '../yield/abi';
import { BAG_STEPS_ABI, KIND } from './abi';
import { shareOf, type LocalStep } from './flow';
import { StepsError, type Money, type StepCall } from './types';

// -----------------------------------------------------------------------------
// The steps on one network as one call to BagSteps, plus an exact approval when the money is a token.
//
// Each step is quoted on what the step before is expected to give, and on pools as the earlier steps leave them. A
// minimum allows for every slippage before it: when the money that arrives is 1% short, the next step may be too.
//
// Signs and sends nothing.
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
const BPS = BigInt(10_000);
const DEFAULT_SLIPPAGE_BPS = 100;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface StepsDeps extends ComposeDeps {
  /** BagSteps on this network. */
  steps: Hex;
}

export interface StepGain {
  /** Position in the steps that were planned. */
  step: number;
  /** What the user receives. For a deposit: the token put in, now in their name at `place`. */
  token: string;
  symbol?: string;
  place?: 'AAVE' | Hex;
  expected: bigint;
  minimum: bigint;
}

export interface StagePlan {
  calls: StepCall[];
  gains: StepGain[];
  /** What is left for the next stage, or returned to the user. */
  left: { token: string; expected: bigint; minimum: bigint } | null;
  /** The most any one swap loses. */
  impactBps: number;
}

interface Trade {
  weight: bigint;
  tokenOut: Hex;
  minOut: bigint;
  hops: Hop[];
}

export async function planSteps(
  deps: StepsDeps,
  input: { owner: Hex; money: Money; steps: LocalStep[]; slippageBps?: number; maxImpactBps?: number }
): Promise<StagePlan> {
  const { owner, money, steps, slippageBps = DEFAULT_SLIPPAGE_BPS, maxImpactBps = DEFAULT_MAX_PRICE_IMPACT_BPS } = input;
  const { weth } = deps.search.venues;
  const shown = (t: string) => (same(t, weth) ? zeroAddress : t);
  const paysEth = money.token === zeroAddress;
  // The contract holds ETH as WETH on the way.
  let token = getAddress(paysEth ? weth : money.token);
  let expected = money.amount;
  let minimum = money.amount;
  let impactBps = 0;
  const gains: StepGain[] = [];
  const encoded: { kind: number; bps: bigint; vault: Hex; minShares: bigint; trades: Trade[] }[] = [];

  // Swaps already planned run first, so every later quote is made on top of them.
  const ran: RouteQuery[] = [];
  const onTop: QuoteRoutes = async (queries, inOrder = 0) => (await deps.search.quote([...ran, ...queries], ran.length + inOrder)).slice(ran.length);

  for (const [i, s] of steps.entries()) {
    const share = BigInt(shareOf(s));
    const spend = (expected * share) / BPS;
    const floor = (minimum * share) / BPS;
    if (floor <= ZERO) throw new StepsError('The amount is too small to split between these steps.');
    const encode = (kind: number, more: Partial<(typeof encoded)[number]> = {}) => encoded.push({ kind, bps: share, vault: zeroAddress, minShares: ZERO, trades: [], ...more });

    if (s.kind === 'LEND' || s.kind === 'VAULT') {
      if (s.kind === 'LEND') encode(KIND.LEND);
      else {
        const shares = (await deps.client.readContract({ address: s.vault, abi: ERC4626_ABI, functionName: 'previewDeposit', args: [floor] })) as bigint;
        encode(KIND.VAULT, { vault: s.vault, minShares: enforceable((shares * BigInt(999)) / BigInt(1000), 'the vault share') });
      }
      gains.push({ step: i, token: shown(token), place: s.kind === 'LEND' ? 'AAVE' : s.vault, expected: spend, minimum: floor });
    } else {
      const wanted = s.kind === 'SWAP' ? [{ address: s.token === zeroAddress ? weth : getAddress(s.token), symbol: s.symbol, weightBps: 10_000 }] : s.tokens;
      // ETH to WETH and the like: the money already is what the step asks for.
      if (s.kind === 'SWAP' && same(wanted[0].address, token)) continue;
      const pays = splitByBps(spend, wanted.map((w) => w.weightBps));
      const swaps = wanted.flatMap((w, j) => (same(w.address, token) ? [] : [{ tokenIn: token, tokenOut: w.address, amountIn: pays[j], symbol: w.symbol, port: `${j}` }]));
      const planned = swaps.length > 0 ? await planSwaps(deps, swaps, maxImpactBps, { ...deps.search, quote: onTop }) : { swaps: [], impactBps: 0 };
      impactBps = Math.max(impactBps, planned.impactBps);
      // Less money in gives at least the same share less out, so scaling a quote down is safe.
      const lowest = (out: bigint) => (withSlippage(out, slippageBps) * floor) / spend;
      const trades = wanted.flatMap((w, j): Trade[] => {
        const plan = planned.swaps.find((p) => p.port === `${j}`)?.plan;
        if (!plan) return [{ weight: pays[j], tokenOut: token, minOut: ZERO, hops: [] }];
        return plan.parts.map((p) => ({ weight: p.amountIn, tokenOut: getAddress(w.address), minOut: enforceable(lowest(p.amountOut), w.symbol), hops: p.hops }));
      });
      encode(KIND[s.kind], { trades });
      for (const p of planned.swaps) for (const part of p.plan.parts) ran.push({ tokenIn: p.tokenIn, amountIn: part.amountIn, hops: part.hops });

      const got = wanted.map((w, j) => {
        const plan = planned.swaps.find((p) => p.port === `${j}`)?.plan;
        if (!plan) return { expected: pays[j], minimum: (pays[j] * floor) / spend };
        return { expected: plan.amountOut, minimum: plan.parts.reduce((sum, p) => sum + lowest(p.amountOut), ZERO) };
      });
      if (s.kind === 'SWAP') {
        token = getAddress(wanted[0].address);
        ({ expected, minimum } = got[0]);
        continue;
      }
      wanted.forEach((w, j) => gains.push({ step: i, token: w.address, symbol: w.symbol, ...got[j] }));
    }
    expected -= spend;
    minimum -= floor;
  }

  const left = expected > ZERO ? { token: shown(token), expected, minimum } : null;
  if (encoded.length === 0) return { calls: [], gains, left, impactBps };

  const data = encodeFunctionData({
    abi: BAG_STEPS_ABI,
    functionName: 'run',
    args: [paysEth ? zeroAddress : token0(money), money.amount, encoded, true, BigInt(Math.floor(deps.now() / 1000) + TRANSACTION_TTL_SECONDS)],
  });
  const calls: StepCall[] = [{ to: deps.steps, data, value: paysEth ? money.amount : ZERO, label: 'Run the steps' }];
  if (!paysEth) {
    const allowed = await deps.client.readContract({ address: token0(money), abi: erc20Abi, functionName: 'allowance', args: [owner, deps.steps] });
    if (allowed < money.amount) {
      calls.unshift({ to: token0(money), data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [deps.steps, money.amount] }), value: ZERO, label: 'Allow exactly this amount' });
    }
  }
  return { calls, gains, left, impactBps };
}

const token0 = (m: Money) => getAddress(m.token);
