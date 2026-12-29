import { parseAbi, parseEventLogs, zeroAddress, type Log } from 'viem';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { scaledFromSupply, scaledFromWithdraw } from '@/lib/lending/aave-math';
import { readPoolEvents } from '@/lib/lending/aave-pool';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import type { Arm } from './catalog';

// -----------------------------------------------------------------------------
// What a strategy position holds and what went in and out of it, computed only from the
// events of contracts BAG pins, never from quotes. Nothing here is custody: the tokens,
// aTokens and vault shares sit in the user's own wallet, and this is a record of which
// of them belong to which strategy.
// -----------------------------------------------------------------------------

type Hex = `0x${string}`;
const ZERO = BigInt(0);

export type PayWith = 'NATIVE' | 'STABLE';

export interface PositionArm {
  arm: Arm;
  /** Vault shares, or Aave's scaled units. Zero for a basket. */
  units: bigint;
  /** Plain tokens of this arm in the wallet, by lowercase address. */
  tokens: Record<string, bigint>;
}

export interface Position {
  id: string;
  chain: BagChain;
  name: string;
  pay: PayWith;
  createdAt: number;
  /** In the payment token. Null for lending found in the wallet that BAG has no record of. */
  putIn: bigint | null;
  takenOut: bigint;
  arms: PositionArm[];
  txs: Hex[];
}

/** Which arms a token's swap (or wrap) belongs to, and how much each planned. */
export type Split = Record<string, { armId: string; amount: bigint }[]>;

export interface Flow {
  owner: Hex;
  split: Split;
  /** The part of a basket that is the payment token itself: it moves in the record without a transaction. */
  kept: { armId: string; amount: bigint }[];
}

export const EVENTS = parseAbi([
  'event Swapped(address indexed user, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)',
  'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
  'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
]);
const WETH_EVENTS = parseAbi(['event Deposit(address indexed dst, uint256 wad)', 'event Withdrawal(address indexed src, uint256 wad)']);

export const stableOf = (chain: BagChain) => BAG_CHAINS[chain].sweepOutputToken;
export const wethOf = (chain: BagChain) => BAG_CHAINS[chain].wrappedNativeAddress as Hex;
export const payToken = (chain: BagChain, pay: PayWith) =>
  pay === 'NATIVE' ? { address: zeroAddress as Hex, symbol: 'ETH', decimals: 18 } : { ...stableOf(chain), address: stableOf(chain).address as Hex };

/** `total` in proportion to `parts`; the last takes the rounding remainder. */
export function shareOut(total: bigint, parts: readonly bigint[]): bigint[] {
  const sum = parts.reduce((a, b) => a + b, ZERO);
  if (sum <= ZERO) throw new Error('Nothing to share between.');
  const out = parts.map((p) => (total * p) / sum);
  out[out.length - 1] = total - out.slice(0, -1).reduce((a, b) => a + b, ZERO);
  return out;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const move = (arm: PositionArm, token: string, delta: bigint) => {
  const key = token.toLowerCase();
  const next = (arm.tokens[key] ?? ZERO) + delta;
  if (next > ZERO) arm.tokens[key] = next;
  else delete arm.tokens[key];
};

/** The position after one confirmed transaction. `composer` is the only contract whose swaps count. */
export function applyReceipt(before: Position, composer: Hex, flow: Flow, receipt: { transactionHash: Hex; logs: Log[] }): Position {
  if (before.txs.some((h) => same(h, receipt.transactionHash))) return before;
  const p: Position = { ...before, txs: [...before.txs, receipt.transactionHash], arms: before.arms.map((a) => ({ ...a, tokens: { ...a.tokens } })) };
  const pay = payToken(p.chain, p.pay).address;
  const weth = wethOf(p.chain);
  const mine = (a: string) => same(a, flow.owner);
  const spent = (n: bigint) => void (p.putIn = p.putIn === null ? null : p.putIn + n);
  const assign = (token: string, total: bigint, sign: 1 | -1) => {
    const parts = flow.split[token.toLowerCase()];
    if (!parts?.length) return;
    shareOut(total, parts.map((x) => x.amount)).forEach((n, i) => {
      const arm = p.arms.find((a) => a.arm.id === parts[i].armId);
      if (arm) move(arm, token, sign === 1 ? n : -n);
    });
  };
  const lend = (arm: PositionArm, asset: string, amount: bigint, units: bigint, deposit: boolean) => {
    arm.units += deposit ? units : -units;
    if (arm.units < ZERO) arm.units = ZERO;
    if (!same(asset, pay)) move(arm, asset, deposit ? -amount : amount);
    else if (deposit) spent(amount);
    else p.takenOut += amount;
  };
  const from = (address: string) => receipt.logs.filter((l) => same(l.address, address));

  // Order matters: money is swapped or wrapped into an arm before it is lent, and withdrawn before it is sold.
  const steps: { at: number; run: () => void }[] = [];
  const at = (l: { logIndex: number | null }) => Number(l.logIndex);
  for (const e of parseEventLogs({ abi: EVENTS, eventName: 'Swapped', logs: from(composer) })) {
    if (!mine(e.args.user)) continue;
    const { tokenIn, tokenOut, amountIn, amountOut } = e.args;
    steps.push({
      at: at(e),
      run: () => {
        // The composer wraps ETH first, so a purchase with ETH reports WETH going in.
        if (same(tokenIn, pay) || (p.pay === 'NATIVE' && same(tokenIn, weth))) spent(amountIn);
        else assign(tokenIn, amountIn, -1);
        if (same(tokenOut, pay)) p.takenOut += amountOut;
        else assign(tokenOut, amountOut, 1);
      },
    });
  }
  for (const e of parseEventLogs({ abi: WETH_EVENTS, logs: from(weth) })) {
    const deposit = e.eventName === 'Deposit';
    if (!mine(deposit ? e.args.dst : e.args.src)) continue;
    const amount = e.args.wad;
    steps.push({
      at: at(e),
      run: () => {
        if (deposit) spent(amount);
        else p.takenOut += amount;
        assign(weth, amount, deposit ? 1 : -1);
      },
    });
  }
  for (const arm of p.arms) {
    const a = arm.arm;
    if (a.kind === 'VAULT') {
      for (const e of parseEventLogs({ abi: EVENTS, eventName: ['Deposit', 'Withdraw'], logs: from(a.vault) })) {
        if (!mine(e.args.owner)) continue;
        steps.push({ at: at(e), run: () => lend(arm, a.asset.address, e.args.assets, e.args.shares, e.eventName === 'Deposit') });
      }
    }
    if (a.kind === 'AAVE') {
      const market = aaveMarket(p.chain);
      if (!market) continue;
      for (const e of readPoolEvents(market, flow.owner, receipt.logs)) {
        if (!same(e.asset, a.asset.address)) continue;
        const deposit = e.kind === 'SUPPLY';
        const units = deposit ? scaledFromSupply(e.amountRaw, e.index) : scaledFromWithdraw(e.amountRaw, e.index);
        steps.push({ at: e.logIndex, run: () => lend(arm, a.asset.address, e.amountRaw, units, deposit) });
      }
    }
  }
  for (const s of steps.sort((a, b) => a.at - b.at)) s.run();
  return p;
}

/** Books the part of a basket that is the payment token itself. Call once per purchase or sale, after it confirmed. */
export function applyKept(before: Position, flow: Flow, direction: 'OPEN' | 'CLOSE'): Position {
  if (flow.kept.length === 0) return before;
  const p: Position = { ...before, arms: before.arms.map((a) => ({ ...a, tokens: { ...a.tokens } })) };
  const token = payToken(p.chain, p.pay).address;
  for (const k of flow.kept) {
    const arm = p.arms.find((a) => a.arm.id === k.armId);
    if (!arm) continue;
    move(arm, token, direction === 'OPEN' ? k.amount : -k.amount);
    if (direction === 'CLOSE') p.takenOut += k.amount;
    else if (p.putIn !== null) p.putIn += k.amount;
  }
  return p;
}

/** Rounding leaves a few of the smallest units behind after everything was taken back: that arm is finished. */
export function dropEmptied(p: Position, armIds: readonly string[]): Position {
  return { ...p, arms: p.arms.map((a) => (armIds.includes(a.arm.id) ? { ...a, units: ZERO, tokens: {} } : a)) };
}

export const isEmpty = (p: Position): boolean => p.arms.every((a) => a.units === ZERO && Object.keys(a.tokens).length === 0);
