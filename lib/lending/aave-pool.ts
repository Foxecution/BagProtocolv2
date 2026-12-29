import { encodeFunctionData, maxUint256, parseAbi, parseEventLogs, type Log } from 'viem';
import type { AaveMarket } from './aave-markets';

// Pure transaction building and receipt reading for Aave's V3 pool.
//
// The pool has its own `multicall`, so a whole basket goes in, or comes out, in
// ONE transaction with the user as msg.sender. That needs no BAG contract: BAG
// never holds the tokens or the aTokens, and there is nothing to deploy.

export const AAVE_POOL_ABI = parseAbi([
  'struct ReserveData { uint256 configuration; uint128 liquidityIndex; uint128 currentLiquidityRate; uint128 variableBorrowIndex; uint128 currentVariableBorrowRate; uint128 currentStableBorrowRate; uint40 lastUpdateTimestamp; uint16 id; address aTokenAddress; address stableDebtTokenAddress; address variableDebtTokenAddress; address interestRateStrategyAddress; uint128 accruedToTreasury; uint128 unbacked; uint128 isolationModeTotalDebt; }',
  'function multicall(bytes[] data) returns (bytes[])',
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
  'function getReserveData(address asset) view returns (ReserveData)',
  'function getReserveNormalizedIncome(address asset) view returns (uint256)',
  'function getVirtualUnderlyingBalance(address asset) view returns (uint128)',
  'event Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)',
  'event Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)',
  'event ReserveDataUpdated(address indexed reserve, uint256 liquidityRate, uint256 stableBorrowRate, uint256 variableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex)',
]);

export const ATOKEN_ABI = parseAbi([
  'function balanceOf(address user) view returns (uint256)',
  'function scaledBalanceOf(address user) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
]);

export interface ZapTransaction {
  transaction: { to: string; data: string; value: string; chainId: number };
  approvals: { token: string; spender: string; amountRaw: string }[];
}

type Hex = `0x${string}`;

function poolMulticall(market: AaveMarket, chainId: number, calls: Hex[]): ZapTransaction['transaction'] {
  if (calls.length === 0) throw new Error('Nothing to send to Aave.');
  // One token needs no batch; a pool without `multicall` can take nothing else.
  if (!market.multicall) {
    if (calls.length > 1) throw new Error('This Aave market takes one token per transaction.');
    return { to: market.pool, data: calls[0], value: '0', chainId };
  }
  return { to: market.pool, data: encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'multicall', args: [calls] }), value: '0', chainId };
}

/** Deposits every leg for `owner` in one transaction. Approvals are for the exact amounts, to the pool only. */
export function buildDeposit(market: AaveMarket, chainId: number, owner: string, legs: { asset: string; amountRaw: bigint }[]): ZapTransaction {
  if (legs.some((l) => l.amountRaw <= BigInt(0))) throw new Error('Deposit amounts must be positive.');
  return {
    transaction: poolMulticall(
      market,
      chainId,
      legs.map((l) => encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'supply', args: [l.asset as Hex, l.amountRaw, owner as Hex, 0] }))
    ),
    approvals: legs.map((l) => ({ token: l.asset, spender: market.pool, amountRaw: l.amountRaw.toString() })),
  };
}

/** Withdraws every leg to `owner` in one transaction. 'MAX' takes the whole balance, yield up to that block included. */
export function buildWithdraw(market: AaveMarket, chainId: number, owner: string, legs: { asset: string; amountRaw: bigint | 'MAX' }[]): ZapTransaction {
  if (legs.some((l) => l.amountRaw !== 'MAX' && l.amountRaw <= BigInt(0))) throw new Error('Withdrawal amounts must be positive.');
  return {
    transaction: poolMulticall(
      market,
      chainId,
      legs.map((l) =>
        encodeFunctionData({ abi: AAVE_POOL_ABI, functionName: 'withdraw', args: [l.asset as Hex, l.amountRaw === 'MAX' ? maxUint256 : l.amountRaw, owner as Hex] })
      )
    ),
    approvals: [],
  };
}

export interface PoolEvent {
  kind: 'SUPPLY' | 'WITHDRAW';
  asset: string;
  amountRaw: bigint;
  index: bigint;
  logIndex: number;
}

/**
 * `owner`'s own deposits and withdrawals in a receipt. Only logs of the pinned pool count, a deposit must credit
 * `owner` and a withdrawal must come from and go to `owner`. The index is the one the pool published just before.
 */
export function readPoolEvents(market: AaveMarket, owner: string, logs: Log[]): PoolEvent[] {
  const pool = market.pool.toLowerCase();
  const me = owner.toLowerCase();
  const parsed = parseEventLogs({ abi: AAVE_POOL_ABI, logs: logs.filter((l) => l.address.toLowerCase() === pool) });
  parsed.sort((a, b) => Number(a.logIndex) - Number(b.logIndex));
  const index = new Map<string, bigint>();
  const out: PoolEvent[] = [];
  for (const e of parsed) {
    const asset = e.args.reserve.toLowerCase();
    if (e.eventName === 'ReserveDataUpdated') {
      index.set(asset, e.args.liquidityIndex);
      continue;
    }
    const mine =
      e.eventName === 'Supply' ? e.args.onBehalfOf.toLowerCase() === me : e.args.user.toLowerCase() === me && e.args.to.toLowerCase() === me;
    if (!mine) continue;
    const at = index.get(asset);
    if (at === undefined) throw new Error('Aave did not publish a liquidity index for this deposit.');
    out.push({ kind: e.eventName === 'Supply' ? 'SUPPLY' : 'WITHDRAW', asset, amountRaw: e.args.amount, index: at, logIndex: Number(e.logIndex) });
  }
  return out;
}
