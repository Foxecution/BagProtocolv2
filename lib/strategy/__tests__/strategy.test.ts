import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, parseAbi, zeroAddress, type Hex, type Log } from 'viem';
import { BAG_STEPS_ABI, KIND } from '@/lib/steps/abi';
import { BAG_COMPOSER_ABI } from '@/lib/bag-composer/abi';
import type { ComposeDeps } from '@/lib/bag-composer/compose';
import { COMPOSER_VENUES } from '@/lib/bag-composer/config';
import type { QuoteRoutes } from '@/lib/bag-composer/quoter';
import { AAVE_MARKETS } from '@/lib/lending/aave-markets';
import { AAVE_POOL_ABI } from '@/lib/lending/aave-pool';
import { RAY } from '@/lib/lending/aave-math';
import { ERC4626_ABI } from '@/lib/yield/abi';
import { BAG_CHAINS_LIST } from '@/lib/config/chains';
import { AAVE_ARM, STOCKS_ARM, VAULT_ARM, bagArm, builtInArms, presetsFor, type Arm } from '../catalog';
import { applyKept, applyReceipt, dropEmptied, isEmpty, payToken, shareOut, stableOf, wethOf, type Flow, type Position } from '../ledger';
import { applyOnce, planOpenOnce } from '../once';
import { planClose, planOpen, toBps, type StrategyCall } from '../plan';
import { readHoldings, unrecordedLending } from '../reads';

const n = (x: number | string) => BigInt(x);
const ZERO = n(0);
const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const COMPOSER = getAddress('0x00000000000000000000000000000000000c0de0');
const chain = 'arbitrum' as const;
const arms = builtInArms(chain);
const arm = (id: string) => arms.find((a) => a.id === id)!;
const stocks = arm(STOCKS_ARM) as Extract<Arm, { kind: 'BASKET' }>;
const aave = arm(AAVE_ARM) as Extract<Arm, { kind: 'AAVE' }>;
const vault = arm(VAULT_ARM) as Extract<Arm, { kind: 'VAULT' }>;
const market = AAVE_MARKETS[chain]!;
const stable = stableOf(chain).address as Hex;
const weth = wethOf(chain);
const ETH = n(10) ** n(18);

/** Every token is worth the same and a pool costs `bps`. */
const flat = (bps: number): QuoteRoutes => async (queries) =>
  queries.map((q) => q.hops.reduce((out, h) => (h.venue === 0 && h.fee === 3000 ? (out * n(10000 - bps)) / n(10000) : ZERO), q.amountIn));

interface World {
  balances?: Record<string, bigint>;
  /** Whole tokens; undefined: no cap. */
  cap?: bigint;
  supplied?: bigint;
  treasury?: bigint;
}
function deps(world: World = {}, bps = 0): ComposeDeps {
  const readContract = async ({ address, functionName, args = [] }: { address: string; functionName: string; args?: unknown[] }) => {
    const bal = world.balances?.[address.toLowerCase()] ?? ZERO;
    switch (functionName) {
      case 'allowance': return ZERO;
      case 'balanceOf': case 'scaledBalanceOf': return bal;
      case 'asset': return vault.asset.address;
      case 'previewDeposit': return (args[0] as bigint) * n(10) ** n(12);
      case 'convertToAssets': return (args[0] as bigint) / n(10) ** n(12);
      case 'totalSupply': return world.supplied ?? ZERO;
      case 'getReserveNormalizedIncome': return RAY;
      case 'getReserveData':
        return { configuration: (n(1) << n(56)) | ((world.cap ?? ZERO) << n(116)), liquidityIndex: RAY, currentLiquidityRate: ZERO, aTokenAddress: aave.aToken, accruedToTreasury: world.treasury ?? ZERO };
      default: throw new Error(functionName);
    }
  };
  return { client: { readContract } as never, composer: COMPOSER, search: { chain, venues: COMPOSER_VENUES[chain], quote: flat(bps) }, now: () => 1_000_000, referenceImpactBps: async () => null };
}

const approved = (c: StrategyCall) => decodeFunctionData({ abi: erc20Abi, data: c.data }).args as [Hex, bigint];
const swapLegs = (c: StrategyCall) => decodeFunctionData({ abi: BAG_COMPOSER_ABI, data: c.data }).args![0] as unknown as { tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint }[];

const position = (over: Partial<Position> = {}): Position => ({
  id: '1', chain, name: 'x', pay: 'NATIVE', createdAt: 0, putIn: ZERO, takenOut: ZERO, txs: [],
  arms: [stocks, aave, vault].map((a) => ({ arm: a, units: ZERO, tokens: {} })), ...over,
});

let index = 0;
const log = (address: string, abi: readonly unknown[], eventName: string, args: Record<string, unknown>): Log => {
  const item = (abi as { type: string; name: string; inputs: { name: string; indexed?: boolean; type: string }[] }[]).find((x) => x.type === 'event' && x.name === eventName)!;
  const plain = item.inputs.filter((i) => !i.indexed);
  return { address, topics: encodeEventTopics({ abi, eventName, args } as never), data: encodeAbiParameters(plain, plain.map((i) => args[i.name])), logIndex: index++ } as unknown as Log;
};
const SWAPPED = parseAbi(['event Swapped(address indexed user, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)']);
const VAULT = parseAbi(['event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)', 'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)']);
const swapped = (tokenIn: string, tokenOut: string, amountIn: bigint, amountOut: bigint, user = OWNER, at = COMPOSER) => log(at, SWAPPED, 'Swapped', { user, tokenIn, tokenOut, amountIn, amountOut });
const receipt = (hash: string, logs: Log[]) => ({ transactionHash: `0x${hash.padStart(64, '0')}` as Hex, logs });

describe('catalog', () => {
  it('offers only sound mixes on every network, with Aave where it exists and is open', () => {
    for (const c of BAG_CHAINS_LIST) {
      for (const full of [[], [AAVE_ARM]]) {
        for (const p of presetsFor(c, full)) {
          expect(Object.values(p.mix).reduce((a, b) => a + b, 0)).toBe(100);
          for (const id of Object.keys(p.mix)) expect(builtInArms(c).map((a) => a.id)).toContain(id);
          if (full.length) expect(p.mix[AAVE_ARM]).toBeUndefined();
        }
      }
    }
    expect(builtInArms('robinhood').some((a) => a.kind === 'AAVE')).toBe(false);
  });

  it('takes a Bag only when every token has an address and the shares are whole', () => {
    const token = (weightBps: number) => ({ symbol: 'A', address: stocks.tokens[0].address, weightBps });
    expect(bagArm(chain, { id: '1', name: 'B', composition: [token(10000)] })?.id).toBe('bag:1');
    expect(bagArm(chain, { id: '1', name: 'B', composition: [token(9000)] })).toBeNull();
    expect(bagArm(chain, { id: '1', name: 'B', composition: [{ symbol: 'A', weightBps: 10000 }] })).toBeNull();
  });
});

describe('planOpen', () => {
  const mix = [{ arm: stocks, weightBps: 4000 }, { arm: aave, weightBps: 3000 }, { arm: vault, weightBps: 3000 }];

  it('buys everything with ETH in one swap and lends only the guaranteed part', async () => {
    const plan = await planOpen(deps(), { chain, owner: OWNER, pay: 'NATIVE', amount: ETH, arms: mix });
    const [swap, ...rest] = plan.calls;
    expect(swap.to).toBe(COMPOSER);
    expect(swap.value).toBe(ETH);
    const legs = swapLegs(swap);
    expect(legs.reduce((s, l) => s + l.amountIn, ZERO)).toBe(ETH);
    const guaranteed = legs.filter((l) => l.tokenOut.toLowerCase() === stable.toLowerCase()).reduce((s, l) => s + l.minOut, ZERO);
    expect(rest.map((c) => c.to.toLowerCase())).toEqual([stable, market.pool, stable, vault.vault].map((a) => a.toLowerCase()));
    const [[pool, toAave], [vaultAddress, toVault]] = [approved(rest[0]), approved(rest[2])];
    expect([pool, vaultAddress].map((a) => a.toLowerCase())).toEqual([market.pool, vault.vault].map((a) => a.toLowerCase()));
    expect(toAave + toVault).toBe(guaranteed);
    expect(decodeFunctionData({ abi: AAVE_POOL_ABI, data: rest[1].data }).args).toEqual([getAddress(stable), toAave, OWNER, 0]);
    expect(decodeFunctionData({ abi: ERC4626_ABI, data: rest[3].data }).args).toEqual([toVault, OWNER]);
  });

  it('lends the payment itself without a swap when it already is the right token', async () => {
    const plan = await planOpen(deps(), { chain, owner: OWNER, pay: 'STABLE', amount: n(1_000_000), arms: [{ arm: aave, weightBps: 5000 }, { arm: vault, weightBps: 5000 }] });
    expect(plan.calls.some((c) => c.to === COMPOSER)).toBe(false);
    expect(approved(plan.calls[0])[1]).toBe(n(500_000));
    expect(plan.calls.every((c) => c.value === ZERO)).toBe(true);
  });

  it('wraps ETH for an arm that wants WETH, and keeps the payment token of a basket as it is', async () => {
    const eth: Arm = { id: 'e', name: 'E', kind: 'BASKET', tokens: [{ address: weth, symbol: 'WETH', decimals: 18, weightBps: 10000 }] };
    const wrap = await planOpen(deps(), { chain, owner: OWNER, pay: 'NATIVE', amount: ETH, arms: [{ arm: eth, weightBps: 10000 }] });
    expect(wrap.calls.map((c) => [c.to, c.value])).toEqual([[weth, ETH]]);
    const mixed: Arm = { id: 'm', name: 'M', kind: 'BASKET', tokens: [{ ...stocks.tokens[0], weightBps: 5000 }, { address: stable, symbol: 'USDC', decimals: 6, weightBps: 5000 }] };
    const kept = await planOpen(deps(), { chain, owner: OWNER, pay: 'STABLE', amount: n(1_000_000), arms: [{ arm: mixed, weightBps: 10000 }] });
    expect(kept.flow.kept).toEqual([{ armId: 'm', amount: n(500_000) }]);
    expect(approved(kept.calls[0])).toEqual([COMPOSER, n(500_000)]);
  });

  it('refuses a full Aave market, counting what Aave owes its treasury', async () => {
    const open = (world: World) => planOpen(deps(world), { chain, owner: OWNER, pay: 'STABLE', amount: n(1_000_000), arms: [{ arm: aave, weightBps: 10000 }] });
    await expect(open({ cap: n(10), supplied: n(8_000_000) })).resolves.toBeTruthy();
    await expect(open({ cap: n(10), supplied: n(8_000_000), treasury: n(1_500_000) })).rejects.toThrow('reached its limit');
  });

  it('refuses shares that are not 100% and amounts too small to split', async () => {
    const base = { chain, owner: OWNER, pay: 'NATIVE' as const };
    await expect(planOpen(deps(), { ...base, amount: ETH, arms: [{ arm: stocks, weightBps: 9000 }] })).rejects.toThrow('10000');
    await expect(planOpen(deps(), { ...base, amount: n(2), arms: mix })).rejects.toThrow('too small');
    await expect(planOpen(deps(), { ...base, amount: ETH, arms: [] })).rejects.toThrow('at least one');
  });
});

describe('ledger', () => {
  it('books what the pinned contracts report, once, and nobody else\'s events', () => {
    const flow: Flow = { owner: OWNER, kept: [], split: { [stable.toLowerCase()]: [{ armId: AAVE_ARM, amount: n(1) }, { armId: VAULT_ARM, amount: n(1) }], [stocks.tokens[0].address.toLowerCase()]: [{ armId: STOCKS_ARM, amount: n(1) }] } };
    const other = getAddress('0x2222222222222222222222222222222222222222');
    const buy = receipt('1', [
      swapped(weth, stable, n(600), n(1000)),
      swapped(weth, stocks.tokens[0].address, n(400), n(77)),
      swapped(weth, stable, n(5), n(5), other),
      swapped(weth, stable, n(5), n(5), OWNER, other),
    ]);
    let p = applyReceipt(position(), COMPOSER, flow, buy);
    p = applyReceipt(p, COMPOSER, flow, buy);
    expect(p.putIn).toBe(n(1000));
    expect(p.arms.map((a) => Object.values(a.tokens))).toEqual([[n(77)], [n(500)], [n(500)]]);

    p = applyReceipt(p, COMPOSER, flow, receipt('2', [
      log(market.pool, AAVE_POOL_ABI, 'ReserveDataUpdated', { reserve: stable, liquidityRate: ZERO, stableBorrowRate: ZERO, variableBorrowRate: ZERO, liquidityIndex: RAY * n(2), variableBorrowIndex: RAY }),
      log(market.pool, AAVE_POOL_ABI, 'Supply', { reserve: stable, user: OWNER, onBehalfOf: OWNER, amount: n(490), referralCode: 0 }),
      log(vault.vault, VAULT, 'Deposit', { sender: OWNER, owner: OWNER, assets: n(490), shares: n(4900) }),
    ]));
    // The slippage remainder stays in the wallet and still counts.
    expect(p.arms.slice(1).map((a) => [a.units, a.tokens[stable.toLowerCase()]])).toEqual([[n(245), n(10)], [n(4900), n(10)]]);
    expect(p.putIn).toBe(n(1000));

    p = applyReceipt(p, COMPOSER, flow, receipt('3', [log(vault.vault, VAULT, 'Withdraw', { sender: OWNER, receiver: OWNER, owner: OWNER, assets: n(500), shares: n(4900) }), swapped(stable, zeroAddress, n(510), n(300))]));
    p = applyReceipt(p, COMPOSER, { ...flow, split: { [stable.toLowerCase()]: [{ armId: VAULT_ARM, amount: n(1) }] } }, receipt('4', []));
    expect(p.takenOut).toBe(n(300));
  });

  it('counts a deposit paid straight from the wallet as money put in, and its withdrawal as money taken out', () => {
    const flow: Flow = { owner: OWNER, kept: [], split: {} };
    let p = applyReceipt(position({ pay: 'STABLE' }), COMPOSER, flow, receipt('1', [log(vault.vault, VAULT, 'Deposit', { sender: OWNER, owner: OWNER, assets: n(500), shares: n(5000) })]));
    expect([p.putIn, p.arms[2].units, p.arms[2].tokens]).toEqual([n(500), n(5000), {}]);
    p = applyReceipt(p, COMPOSER, flow, receipt('2', [log(vault.vault, VAULT, 'Withdraw', { sender: OWNER, receiver: OWNER, owner: OWNER, assets: n(510), shares: n(5000) })]));
    expect([p.takenOut, isEmpty(p)]).toEqual([n(510), true]);
  });

  it('keeps the payment token inside a basket on the books', () => {
    const flow: Flow = { owner: OWNER, split: {}, kept: [{ armId: STOCKS_ARM, amount: n(50) }] };
    const open = applyKept(position({ pay: 'STABLE' }), flow, 'OPEN');
    expect([open.putIn, open.arms[0].tokens[stable.toLowerCase()]]).toEqual([n(50), n(50)]);
    const closed = applyKept(open, flow, 'CLOSE');
    expect([closed.takenOut, isEmpty(closed)]).toEqual([n(50), true]);
  });

  it('never loses a unit when sharing out', () => {
    expect(shareOut(n(100), [n(1), n(1), n(1)])).toEqual([n(33), n(33), n(34)]);
    expect(toBps([n(1), n(1_000_000)]).reduce((a, b) => a + b, 0)).toBe(10000);
    expect(isEmpty(dropEmptied(position({ arms: [{ arm: stocks, units: ZERO, tokens: { a: n(1) } }] }), [STOCKS_ARM]))).toBe(true);
  });
});

describe('planClose', () => {
  const key = stable.toLowerCase();
  const shares = n(1_000_000) * n(10) ** n(12);
  const p = position({ putIn: ETH, arms: [{ arm: aave, units: n(2_000_000), tokens: {} }, { arm: vault, units: shares, tokens: { [key]: n(10_000) } }] });
  const world = (over: Record<string, bigint> = {}): World => ({ balances: { [aave.aToken.toLowerCase()]: n(2_000_000), [vault.vault.toLowerCase()]: shares, [key]: n(10_000), ...over } });
  const close = async (d: ComposeDeps, all = [p], options = {}) => {
    const holdings = await readHoldings(d.client, OWNER, p, all);
    return { holdings, plan: await planClose(d, { position: p, owner: OWNER, holdings, armIds: [AAVE_ARM, VAULT_ARM], shareBps: 10_000, ...options }) };
  };

  it('withdraws first and sells exactly what that frees plus what was left over', async () => {
    const { holdings, plan } = await close(deps(world()));
    expect(holdings.complete).toBe(true);
    expect(plan.calls.map((c) => c.to.toLowerCase())).toEqual([market.pool, vault.vault, stable, COMPOSER].map((a) => a.toLowerCase()));
    expect(decodeFunctionData({ abi: AAVE_POOL_ABI, data: plan.calls[0].data }).args![1]).toBe(n(2) ** n(256) - n(1));
    expect(approved(plan.calls[2])).toEqual([COMPOSER, n(3_010_000)]);
    expect(swapLegs(plan.calls[3]).every((l) => l.tokenOut === zeroAddress)).toBe(true);
    expect(plan.byArm[AAVE_ARM] + plan.byArm[VAULT_ARM]).toBe(plan.expected);
    expect(plan.emptied).toEqual([AAVE_ARM, VAULT_ARM]);
  });

  it('never asks Aave for everything when some of it is not this position\'s', async () => {
    const { plan } = await close(deps(world({ [aave.aToken.toLowerCase()]: n(5_000_000) })));
    expect(decodeFunctionData({ abi: AAVE_POOL_ABI, data: plan.calls[0].data }).args![1]).toBe(n(2_000_000));
  });

  it('works with what is really there when tokens left the wallet, and says so', async () => {
    const { holdings, plan } = await close(deps(world({ [key]: ZERO, [vault.vault.toLowerCase()]: shares / n(2) })));
    expect(holdings.complete).toBe(false);
    expect(approved(plan.calls[2])[1]).toBe(n(2_500_000));
  });

  it('shares a short balance between positions', async () => {
    const twin = { ...p, id: '2' };
    const holdings = await readHoldings(deps(world()).client, OWNER, p, [p, twin]);
    expect(holdings.arms[AAVE_ARM].units).toBe(n(1_000_000));
    expect(holdings.complete).toBe(false);
  });

  it('can withdraw without selling, needing no pool at all', async () => {
    const { plan } = await close(deps(world(), 10_000), [p], { sell: false });
    expect(plan.calls.map((c) => c.to.toLowerCase())).toEqual([market.pool, vault.vault].map((a) => a.toLowerCase()));
  });

  it('finds lending nobody recorded', async () => {
    const found = await unrecordedLending(deps(world()).client, chain, OWNER, arms, [{ ...p, arms: [p.arms[0]] }]);
    expect(found.map((f) => [f.arm.id, f.value])).toEqual([[VAULT_ARM, n(1_000_000)]]);
  });

  it('pays out in the token the position was paid with', () => {
    expect(payToken(chain, 'NATIVE').symbol).toBe('ETH');
    expect(payToken(chain, 'STABLE').address).toBe(stable);
  });
});

describe('opening in one transaction', () => {
  const STEPS = getAddress('0x000000000000000000000000000000000005be95');
  const mix = [{ arm: stocks, weightBps: 4000 }, { arm: aave, weightBps: 3000 }, { arm: vault, weightBps: 3000 }];
  const once = (pay: 'NATIVE' | 'STABLE', amount: bigint, chosen = mix, world: World = {}) => planOpenOnce({ ...deps(world), steps: STEPS }, { chain, owner: OWNER, pay, amount, arms: chosen });
  const run = (c: StrategyCall) => decodeFunctionData({ abi: BAG_STEPS_ABI, data: c.data }).args as unknown as [string, bigint, { kind: number; bps: bigint; trades: unknown[] }[], boolean, bigint];

  it('pays ETH with a single call: baskets first, then one swap for the lending', async () => {
    const plan = (await once('NATIVE', ETH))!;
    expect(plan.calls).toHaveLength(1);
    expect([plan.calls[0].to, plan.calls[0].value]).toEqual([STEPS, ETH]);
    const [tokenIn, amount, steps] = run(plan.calls[0]);
    expect([tokenIn, amount]).toEqual([zeroAddress, ETH]);
    expect(steps.map((s) => [s.kind, Number(s.bps)])).toEqual([[KIND.BUY, 4000], [KIND.SWAP, 10000], [KIND.LEND, 5000], [KIND.VAULT, 10000]]);
    expect(plan.arms.map((a) => [a.armId, a.expected.length])).toEqual([[STOCKS_ARM, 3], [AAVE_ARM, 1], [VAULT_ARM, 1]]);
  });

  it('pays the stablecoin with an exact approval and deposits it without a swap', async () => {
    const plan = (await once('STABLE', n(1_000_000)))!;
    expect(plan.calls).toHaveLength(2);
    expect(approved(plan.calls[0])).toEqual([STEPS, n(1_000_000)]);
    expect(run(plan.calls[1])[2].map((s) => [s.kind, Number(s.bps)])).toEqual([[KIND.LEND, 3000], [KIND.VAULT, 4286], [KIND.BUY, 10000]]);
  });

  it('leaves what does not fit, and wrong input, to the long way; refuses a full Aave', async () => {
    const dai: Arm = { ...vault, id: 'v2', asset: { address: getAddress(`0x${'d'.repeat(40)}`), symbol: 'DAI', decimals: 18 } };
    expect(await once('NATIVE', ETH, [{ arm: vault, weightBps: 5000 }, { arm: dai, weightBps: 5000 }])).toBeNull();
    expect(await once('NATIVE', ETH, [{ arm: stocks, weightBps: 9000 }])).toBeNull();
    await expect(once('STABLE', n(1_000_000), mix, { cap: n(1), supplied: n(1_000_000) })).rejects.toThrow('limit');
  });

  it('books the receipt: tokens to their basket, shares to the vault, and only what was not returned', async () => {
    const plan = (await once('NATIVE', ETH, [{ arm: stocks, weightBps: 4000 }, { arm: vault, weightBps: 6000 }]))!;
    const logs = [
      ...stocks.tokens.map((t, i) => log(STEPS, BAG_STEPS_ABI, 'Bought', { user: OWNER, token: t.address, amount: n(10 + i) })),
      log(vault.vault, parseAbi(['event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)']), 'Deposit', { sender: STEPS, owner: OWNER, assets: n(5), shares: n(77) }),
      log(STEPS, BAG_STEPS_ABI, 'Returned', { user: OWNER, token: zeroAddress, amount: n(3) }),
    ];
    const receipt = { transactionHash: '0xaa' as Hex, logs };
    const p = applyOnce(position(), plan.once, receipt);
    expect(p.putIn).toBe(ETH - n(3));
    expect(Object.values(p.arms[0].tokens)).toEqual([n(10), n(11), n(12)]);
    expect(p.arms[2].units).toBe(n(77));
    expect(applyOnce(p, plan.once, receipt)).toBe(p);
    expect(applyOnce(position(), plan.once, { transactionHash: '0xbb', logs: [] }).txs).toEqual([]);
    const forged = logs.map((l) => ({ ...l, address: COMPOSER }) as Log);
    expect(applyOnce(position(), plan.once, { transactionHash: '0xcc', logs: forged }).putIn).toBe(ZERO);
  });
});
