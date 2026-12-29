import { stellarBagId, stellarSymbol, STELLAR_CASH } from '@/lib/config/stellar';
import type { Bag } from '@/types';

/** A basket as read from the Stellar registry (GET /api/stellar/bags). */
export interface StellarBagRecord {
  id: number;
  creator: string;
  name: string;
  assets: { token: string; weightBps: number }[];
  createdAt: number;
  buys: number;
}

const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const STOCKS = new Set(['tAAPL', 'tNVDA']);

/**
 * The same shape as an EVM Bag, so Explore can list, search and filter all networks together. Value, holders and
 * returns are not recorded on Stellar: `tvl` is NaN, which sorts last, and StellarBagCard does not show them.
 */
export function toBag(record: StellarBagRecord): Bag {
  return {
    id: stellarBagId(record.id),
    name: record.name,
    status: 'ACTIVE',
    version: 1,
    mutability: 'IMMUTABLE',
    creator: { name: shortAddress(record.creator), avatar: '✦', address: record.creator, followers: 0, forks: 0 },
    description: '',
    thesis: '',
    tvl: NaN,
    buys: record.buys,
    followers: 0,
    forks: 0,
    performance7d: 0,
    performance30d: 0,
    performanceYtd: 0,
    chains: ['stellar'],
    composition: record.assets.map(({ token, weightBps }) => {
      const symbol = stellarSymbol(token);
      return { symbol, weight: weightBps / 100, weightBps, address: token, assetType: STOCKS.has(symbol) ? 'stock' : 'crypto', stable: token === STELLAR_CASH.address };
    }),
    rules: { rebalanceFrequency: 'Manual', slippage: 0.5, minInvestment: 0 },
    social: { followers: 0, forks: 0 },
    performance: { returnsYTD: 0 },
    updateLog: [],
  };
}
