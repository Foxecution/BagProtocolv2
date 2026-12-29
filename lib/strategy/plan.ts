import { encodeFunctionData, erc20Abi, parseAbi, type Hex } from 'viem';
import { composePurchase, composeSweep, splitByBps, type ComposeDeps } from '@/lib/bag-composer/compose';
import type { ComposerPurchaseResult } from '@/lib/blockchain/composer';
import type { BagChain } from '@/lib/config/chains';
import { YIELD_VAULTS } from '@/lib/config/yield-vaults';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { buildDeposit, buildWithdraw } from '@/lib/lending/aave-pool';
import { ERC4626_ABI } from '@/lib/yield/abi';
import { buildVaultDeposit } from '@/lib/yield/position';
import type { Arm, TokenInfo, WeightedArm } from './catalog';
import { payToken, shareOut, wethOf, type Flow, type PayWith, type Position, type Split } from './ledger';
import { aaveStatus, type Holdings } from './reads';

// -----------------------------------------------------------------------------
// Turns "put this much into these arms" (and "take this much back") into a list of plain
// calls the user's own wallet makes: wrap, one BagComposer swap for everything that must be
// traded, then a deposit per lending arm. No contract sits in between, so there is nothing to
// deploy, nothing holds the money, and a wallet that can batch signs once.
//
// A swap's result is known only as a minimum when the calls are built, so a lending arm that
// needs a swap deposits that minimum; the little extra stays in the wallet, counted as part of
// the position.
//
// Signs and sends nothing.
// -----------------------------------------------------------------------------

const ZERO = BigInt(0);
const BPS = BigInt(10000);
const WETH_ABI = parseAbi(['function deposit() payable', 'function withdraw(uint256 wad)']);

export interface StrategyCall {
  to: Hex;
  data: Hex;
  value: bigint;
  /** What the wallet is about to do, for the screen. */
  label: string;
}

export interface OpenPlan {
  calls: StrategyCall[];
  flow: Flow;
  /** What each arm is expected to get. */
  arms: { armId: string; pay: bigint; expected: { token: TokenInfo; amount: bigint }[] }[];
  impactBps: number;
  /** How far under its quote a swap may land before everything is refused. */
  slippageBps: number;
}

export interface ClosePlan {
  calls: StrategyCall[];
  flow: Flow;
  /** Expected and guaranteed payment-token amount back. */
  expected: bigint;
  minimum: bigint;
  /** The same expectation by arm. */
  byArm: Record<string, bigint>;
  /** Arms this empties. */
  emptied: string[];
}

export class StrategyError extends Error {}

const key = (address: string) => address.toLowerCase();
const same = (a: string, b: string) => key(a) === key(b);

const approve = (token: TokenInfo, spender: Hex, amount: bigint): StrategyCall => ({
  to: token.address,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
  value: ZERO,
  label: `Allow exactly this amount of ${token.symbol}`,
});

/** Whole bps in proportion to `parts`, each at least 1, that sum to 10000. */
export function toBps(parts: readonly bigint[]): number[] {
  const total = parts.reduce((a, b) => a + b, ZERO);
  if (total <= ZERO) throw new StrategyError('Nothing to swap.');
  const out = parts.map((p) => Math.max(1, Number((p * BPS) / total)));
  const largest = out.indexOf(Math.max(...out));
  out[largest] += 10000 - out.reduce((a, b) => a + b, 0);
  return out;
}

function group<T extends { token: TokenInfo }>(items: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const i of items) out.set(key(i.token.address), [...(out.get(key(i.token.address)) ?? []), i]);
  return out;
}

interface Need {
  arm: Arm;
  token: TokenInfo;
  amount: bigint;
}

const total = (xs: readonly { amount: bigint }[]) => xs.reduce((s, x) => s + x.amount, ZERO);

const SLIPPAGE_BPS = 100;
const MAX_SLIPPAGE_BPS = 1000;

/**
 * Every route is quoted against the pools as they are now, but one transaction runs them one after another. On thin
 * pools an earlier swap moves the price for a later one through the same pool, so the minimum leaves room for that:
 * twice the highest swap cost, and only when it matters.
 */
async function withSharedPools(swaps: number, build: (slippageBps: number) => Promise<ComposerPurchaseResult>): Promise<{ built: ComposerPurchaseResult; slippageBps: number }> {
  const built = await build(SLIPPAGE_BPS);
  const extra = 2 * (built.priceImpact?.impactBps ?? 0);
  if (swaps < 2 || extra <= SLIPPAGE_BPS / 2) return { built, slippageBps: SLIPPAGE_BPS };
  const slippageBps = Math.min(MAX_SLIPPAGE_BPS, SLIPPAGE_BPS + extra);
  return { built: await build(slippageBps), slippageBps };
}

async function depositCall(deps: ComposeDeps, chain: BagChain, owner: Hex, arm: Exclude<Arm, { kind: 'BASKET' }>, amount: bigint): Promise<StrategyCall[]> {
  if (arm.kind === 'AAVE') {
    const market = aaveMarket(chain)!;
    const { room, open } = await aaveStatus(deps.client, chain, arm.asset);
    if (!open) throw new StrategyError(`${arm.name} is not taking deposits right now.`);
    if (room !== null && room < amount) throw new StrategyError(`${arm.name} has reached its limit and cannot take this amount now.`);
    const { transaction } = buildDeposit(market, 0, owner, [{ asset: arm.asset.address, amountRaw: amount }]);
    return [approve(arm.asset, market.pool, amount), { to: market.pool, data: transaction.data as Hex, value: ZERO, label: `Lend ${arm.asset.symbol} on Aave` }];
  }
  const vault = YIELD_VAULTS.find((v) => v.chain === chain && same(v.address, arm.vault));
  if (!vault) throw new StrategyError(`${arm.name} is not a vault BAG knows.`);
  const tx = await buildVaultDeposit(deps.client, vault, owner, amount);
  return [approve(arm.asset, arm.vault, amount), { to: tx.to, data: tx.data, value: ZERO, label: `Deposit ${arm.asset.symbol} into ${arm.name}` }];
}

export async function planOpen(
  deps: ComposeDeps,
  input: { chain: BagChain; owner: Hex; pay: PayWith; amount: bigint; arms: WeightedArm[]; maxImpactBps?: number }
): Promise<OpenPlan> {
  const { chain, owner, pay, amount } = input;
  const arms = input.arms.filter((a) => a.weightBps > 0);
  if (amount <= ZERO) throw new StrategyError('Enter an amount above zero.');
  if (arms.length === 0 || new Set(arms.map((a) => a.arm.id)).size !== arms.length) throw new StrategyError('Choose at least one arm, each once.');
  const payIn = payToken(chain, pay);
  const weth = wethOf(chain);

  // Every token an arm needs, and the payment that goes into it.
  const armPay = splitByBps(amount, arms.map((a) => a.weightBps));
  const needs = arms.flatMap(({ arm }, i): Need[] =>
    arm.kind === 'BASKET'
      ? splitByBps(armPay[i], arm.tokens.map((t) => t.weightBps)).map((n, j) => ({ arm, token: arm.tokens[j] as TokenInfo, amount: n }))
      : [{ arm, token: arm.asset, amount: armPay[i] }]
  );
  if (needs.some((n) => n.amount <= ZERO)) throw new StrategyError('The amount is too small to split between these arms.');

  const isWrap = (t: TokenInfo) => pay === 'NATIVE' && same(t.address, weth);
  const direct = needs.filter((n) => same(n.token.address, payIn.address));
  const wraps = needs.filter((n) => isWrap(n.token));
  const swaps = group(needs.filter((n) => !direct.includes(n) && !wraps.includes(n)));

  const calls: StrategyCall[] = [];
  const split: Split = {};
  const minimum = new Map<string, bigint>();
  const expected = new Map<string, bigint>();
  let impactBps = 0;
  let slippageBps = 0;

  if (wraps.length > 0) {
    const n = total(wraps);
    calls.push({ to: weth, data: encodeFunctionData({ abi: WETH_ABI, functionName: 'deposit' }), value: n, label: 'Wrap ETH' });
    split[key(weth)] = wraps.map((w) => ({ armId: w.arm.id, amount: w.amount }));
    minimum.set(key(weth), n);
    expected.set(key(weth), n);
  }
  if (swaps.size > 0) {
    const wanted = [...swaps.values()];
    const spend = wanted.map(total);
    const swapTotal = spend.reduce((a, b) => a + b, ZERO);
    const weights = toBps(spend);
    const { built, slippageBps: allowed } = await withSharedPools(wanted.length, (bps) => composePurchase(
      {
        chain, signerAddress: owner, inputTokenAddress: payIn.address, inputAmountRaw: swapTotal.toString(),
        legs: wanted.map((w, i) => ({ address: w[0].token.address, symbol: w[0].token.symbol, weightBps: weights[i] })),
        slippageBps: bps, maxPriceImpactBps: input.maxImpactBps,
      },
      deps
    ));
    slippageBps = allowed;
    impactBps = built.priceImpact?.impactBps ?? 0;
    for (const a of built.approvals) calls.push(approve(payIn, a.spender as Hex, BigInt(a.amountRaw)));
    const tx = built.transactionRequest;
    calls.push({ to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value), label: 'Buy everything in one swap' });
    wanted.forEach((w, i) => {
      const token = key(w[0].token.address);
      const out = built.outputs[`swap_${i}.amountOut`].amount;
      split[token] = w.map((n) => ({ armId: n.arm.id, amount: n.amount }));
      expected.set(token, BigInt(out!.estimate!.value));
      minimum.set(token, BigInt(out!.minimum!.value));
    });
  }

  /** This arm's part of what a token's swap or wrap yields. */
  const partOf = (amounts: Map<string, bigint>, need: Need): bigint => {
    if (direct.includes(need)) return need.amount;
    const token = key(need.token.address);
    const parts = split[token];
    return shareOut(amounts.get(token)!, parts.map((p) => p.amount))[parts.findIndex((p) => p.armId === need.arm.id)];
  };

  const deposits = await Promise.all(
    needs.map((n) => {
      if (n.arm.kind === 'BASKET') return [];
      const lent = partOf(minimum, n);
      if (lent <= ZERO) throw new StrategyError(`The amount is too small for ${n.arm.name}.`);
      return depositCall(deps, chain, owner, n.arm, lent);
    })
  );
  calls.push(...deposits.flat());
  return {
    calls,
    flow: { owner, split, kept: direct.filter((d) => d.arm.kind === 'BASKET').map((d) => ({ armId: d.arm.id, amount: d.amount })) },
    arms: arms.map(({ arm }, i) => ({ armId: arm.id, pay: armPay[i], expected: needs.filter((n) => n.arm === arm).map((n) => ({ token: n.token, amount: partOf(expected, n) })) })),
    impactBps,
    slippageBps,
  };
}

/**
 * Takes `shareBps` of the chosen arms back into the payment token. With `sell: false` it only withdraws what is lent
 * and leaves the tokens in the wallet: the way out when no pool can take a sale.
 */
export async function planClose(
  deps: ComposeDeps,
  input: { position: Position; owner: Hex; holdings: Holdings; armIds: string[]; shareBps: number; sell?: boolean; maxImpactBps?: number }
): Promise<ClosePlan> {
  const { position, owner, holdings, shareBps, sell = true } = input;
  const { chain, pay } = position;
  if (!Number.isInteger(shareBps) || shareBps <= 0 || shareBps > 10000) throw new StrategyError('Choose how much to take back.');
  const full = shareBps === 10000;
  const part = (n: bigint) => (full ? n : (n * BigInt(shareBps)) / BPS);
  const chosen = position.arms.filter((a) => input.armIds.includes(a.arm.id));
  const payOut = payToken(chain, pay);
  const weth = wethOf(chain);
  const calls: StrategyCall[] = [];
  const freed: { armId: string; token: TokenInfo; amount: bigint; lent: boolean }[] = [];

  for (const { arm } of chosen) {
    const held = holdings.arms[arm.id];
    if (!held) continue;
    if (arm.kind === 'BASKET') {
      for (const t of arm.tokens) freed.push({ armId: arm.id, token: t, amount: part(held.tokens[key(t.address)] ?? ZERO), lent: false });
      continue;
    }
    const units = part(held.units);
    if (units > ZERO) {
      if (arm.kind === 'AAVE') {
        const amount = part(held.lentValue);
        const all = full && held.ownsAllUnits;
        if (amount > ZERO) {
          const market = aaveMarket(chain)!;
          const { transaction } = buildWithdraw(market, 0, owner, [{ asset: arm.asset.address, amountRaw: all ? 'MAX' : amount }]);
          calls.push({ to: market.pool, data: transaction.data as Hex, value: ZERO, label: `Take ${arm.asset.symbol} back from Aave` });
          freed.push({ armId: arm.id, token: arm.asset, amount, lent: true });
        }
      } else {
        const amount = (await deps.client.readContract({ address: arm.vault, abi: ERC4626_ABI, functionName: 'convertToAssets', args: [units] })) as bigint;
        if (amount > ZERO) {
          calls.push({ to: arm.vault, data: encodeFunctionData({ abi: ERC4626_ABI, functionName: 'redeem', args: [units, owner, owner] }), value: ZERO, label: `Take ${arm.asset.symbol} back from ${arm.name}` });
          freed.push({ armId: arm.id, token: arm.asset, amount, lent: true });
        }
      }
    }
    if (sell) freed.push({ armId: arm.id, token: arm.asset, amount: part(held.tokens[key(arm.asset.address)] ?? ZERO), lent: false });
  }
  if (!sell) {
    if (calls.length === 0) throw new StrategyError('Nothing here is lent out.');
    return { calls, flow: { owner, split: {}, kept: [] }, expected: ZERO, minimum: ZERO, byArm: {}, emptied: [] };
  }

  const parts = freed.filter((f) => f.amount > ZERO);
  if (parts.length === 0) throw new StrategyError('Nothing is left to take back.');
  const byArm: Record<string, bigint> = Object.fromEntries(chosen.map((a) => [a.arm.id, ZERO]));
  const split: Split = {};
  let expected = ZERO;
  let minimum = ZERO;
  const credit = (items: typeof parts, estimate: bigint, floor: bigint) => {
    expected += estimate;
    minimum += floor;
    shareOut(estimate, items.map((x) => x.amount)).forEach((n, i) => (byArm[items[i].armId] += n));
  };
  const sales: (typeof parts)[] = [];
  for (const [token, items] of group(parts)) {
    const n = total(items);
    if (same(token, payOut.address)) {
      credit(items, n, n);
      continue;
    }
    split[token] = items.map(({ armId, amount }) => ({ armId, amount }));
    if (pay === 'NATIVE' && same(token, weth)) {
      calls.push({ to: weth, data: encodeFunctionData({ abi: WETH_ABI, functionName: 'withdraw', args: [n] }), value: ZERO, label: 'Unwrap ETH' });
      credit(items, n, n);
    } else sales.push(items);
  }
  if (sales.length > 0) {
    const { built } = await withSharedPools(sales.length, (bps) => composeSweep(
      {
        chain, signerAddress: owner, outputTokenAddress: pay === 'NATIVE' ? weth : payOut.address, nativeOutput: pay === 'NATIVE',
        inputs: sales.map((s) => ({ address: s[0].token.address, symbol: s[0].token.symbol, amountRaw: total(s).toString() })),
        slippageBps: bps, maxPriceImpactBps: input.maxImpactBps,
      },
      deps
    ));
    for (const a of built.approvals) {
      const token = sales.find((s) => same(s[0].token.address, a.token))![0].token;
      calls.push(approve(token, a.spender as Hex, BigInt(a.amountRaw)));
    }
    const tx = built.transactionRequest;
    calls.push({ to: tx.to as Hex, data: tx.data as Hex, value: BigInt(tx.value), label: 'Sell everything in one swap' });
    sales.forEach((s, i) => {
      const out = built.outputs[`sweep_${i}.amountOut`].amount;
      credit(s, BigInt(out!.estimate!.value), BigInt(out!.minimum!.value));
    });
  }
  return {
    calls,
    flow: { owner, split, kept: parts.filter((x) => !x.lent && same(x.token.address, payOut.address)).map(({ armId, amount }) => ({ armId, amount })) },
    expected, minimum, byArm,
    emptied: full ? chosen.map((a) => a.arm.id) : [],
  };
}
