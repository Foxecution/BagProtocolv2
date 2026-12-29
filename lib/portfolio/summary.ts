import { formatDec, parseDec } from '@/lib/domain/basket-protocol/accounting/decimal';
import type {
  PartialSum,
  PortfolioNetwork,
  PortfolioOverview,
  PortfolioPart,
  PortfolioPosition,
  PortfolioTotals,
  PortfolioYield,
} from './types';

// Adds up the parts of a portfolio. Pure and exact (decimal strings, no floats).

const ZERO = BigInt(0);

/** exposure − cost: both are over the same tracked quantities, so tokens moved out of the wallet are not read as a loss. */
export function unrealizedPnl(p: { exposure: string | null; costBasis: string | null }): string | null {
  return p.exposure === null || p.costBasis === null ? null : formatDec(parseDec(p.exposure) - parseDec(p.costBasis));
}

/** Unrealized P&L ÷ cost basis in basis points, truncated toward zero; null when unknown or nothing was paid. */
export function returnBps(p: { exposure: string | null; costBasis: string | null }): number | null {
  const pnl = unrealizedPnl(p);
  if (pnl === null || p.costBasis === null) return null;
  const cost = parseDec(p.costBasis);
  return cost > ZERO ? Number((parseDec(pnl) * BigInt(10_000)) / cost) : null;
}

function sum(values: (string | null)[]): PartialSum {
  const known = values.filter((v): v is string => v !== null);
  return { amount: formatDec(known.reduce((s, v) => s + parseDec(v), ZERO)), complete: known.length === values.length };
}

const both = (...sums: PartialSum[]): PartialSum => ({
  amount: formatDec(sums.reduce((s, x) => s + parseDec(x.amount), ZERO)),
  complete: sums.every((x) => x.complete),
});

/** `readable` false: a network could not be read, so no sum over it is complete. */
function totalsOf(positions: PortfolioPosition[], yields: PortfolioYield[], readable: boolean): PortfolioTotals {
  const open = positions.filter((p) => !p.closed);
  const unrealized = sum(open.map(unrealizedPnl));
  const realized = sum(positions.map((p) => p.realizedPnl));
  const earned = sum([...yields.map((y) => y.earned), ...positions.map((p) => p.interest)]);
  const priced = open.filter((p) => unrealizedPnl(p) !== null);
  const mark = (s: PartialSum): PartialSum => ({ ...s, complete: s.complete && readable });
  return {
    value: mark(sum([...open.map((p) => p.value), ...yields.map((y) => y.value)])),
    costBasis: mark(sum(open.map((p) => p.costBasis))),
    unrealizedPnl: mark(unrealized),
    realizedPnl: mark(realized),
    yieldEarned: mark(earned),
    totalPnl: mark(both(unrealized, realized, earned)),
    returnBps: returnBps({ exposure: sum(priced.map((p) => p.exposure)).amount, costBasis: sum(priced.map((p) => p.costBasis)).amount }),
  };
}

/** The part of a position that is on one network. Results across networks cannot be split, so they stay unknown. */
function onNetwork(p: PortfolioPosition, network: string): PortfolioPosition {
  if (p.networks.length === 1) return p;
  const assets = p.assets.filter((a) => a.network === network);
  const zeroOrUnknown = (v: string | null) => (v !== null && parseDec(v) === ZERO ? '0' : null);
  const total = (pick: (a: (typeof assets)[number]) => string | null) => {
    const s = sum(assets.map(pick));
    return s.complete ? s.amount : null;
  };
  return {
    ...p,
    assets,
    exposure: total((a) => a.exposure),
    value: total((a) => a.value),
    costBasis: total((a) => a.costBasis),
    realizedPnl: zeroOrUnknown(p.realizedPnl),
    interest: zeroOrUnknown(p.interest),
  };
}

export function buildOverview(parts: PortfolioPart[], asOf: string): PortfolioOverview {
  const networks = new Map<string, PortfolioNetwork>();
  for (const n of parts.flatMap((p) => p.networks)) {
    const seen = networks.get(n.id);
    networks.set(n.id, seen ? { ...seen, status: seen.status === 'ERROR' || n.status === 'ERROR' ? 'ERROR' : 'OK', note: seen.note ?? n.note } : n);
  }
  const byValue = (a: string | null, b: string | null) => {
    const d = parseDec(b ?? '-1') - parseDec(a ?? '-1');
    return d > ZERO ? 1 : d < ZERO ? -1 : 0;
  };
  const positions = parts
    .flatMap((p) => p.positions)
    .sort((a, b) => Number(a.closed) - Number(b.closed) || byValue(a.value, b.value) || a.name.localeCompare(b.name));
  const yields = parts.flatMap((p) => p.yields).sort((a, b) => byValue(a.value, b.value));

  const summaries = [...networks.values()].map((n) => {
    const here = positions.filter((p) => p.networks.includes(n.id)).map((p) => onNetwork(p, n.id));
    return {
      ...n,
      openPositions: here.filter((p) => !p.closed).length,
      totals: totalsOf(here, yields.filter((y) => y.network === n.id), n.status === 'OK'),
    };
  });
  const real = [...networks.values()].filter((n) => !n.testnet);
  return {
    asOf,
    networks: summaries.sort((a, b) => Number(a.testnet) - Number(b.testnet) || byValue(a.totals.value.amount, b.totals.value.amount)),
    positions,
    yields,
    totals: totalsOf(positions.filter((p) => !p.testnet), yields.filter((y) => !y.testnet), real.every((n) => n.status === 'OK')),
  };
}
