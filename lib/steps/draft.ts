import { zeroAddress, type Hex } from 'viem';
import { COMPOSER_VENUES } from '../bag-composer/config';
import { BAG_CHAINS } from '../config/chains';
import { TEST_STOCKS } from '../config/test-tokens';
import { YIELD_VAULTS } from '../config/yield-vaults';
import { formatRawAmount } from '../format';
import { aaveReserve } from '../lending/aave-markets';
import { assetOf, tokenOf, unwrapped } from './flow';
import type { Asset, NetworkId, Step } from './types';

// What the user picks on the screen, without addresses: the same list still makes sense when an earlier step moves the
// money to another network. `resolve` turns it into the steps to run.

export type Draft =
  /** `want`: 'eth', 'stable' or the symbol of a listed token. */
  | { kind: 'SWAP'; want: string }
  | { kind: 'BUY'; symbols: string[]; share: number }
  | { kind: 'LEND'; share: number }
  | { kind: 'VAULT'; share: number }
  | { kind: 'BRIDGE'; to: NetworkId; asset: Asset };

export interface Spot {
  network: NetworkId;
  token: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const listed = (network: NetworkId) => TEST_STOCKS.filter((t) => t.chain === network);
const vaultAt = (at: Spot) => YIELD_VAULTS.find((v) => v.chain === at.network && same(v.asset.address, at.token));

export function tokenInfo(network: NetworkId, token: string): { symbol: string; decimals: number } {
  if (network === 'stellar') return { symbol: 'USDC', decimals: 7 };
  if (unwrapped(network, token) === zeroAddress) return { symbol: 'ETH', decimals: 18 };
  const { sweepOutputToken } = BAG_CHAINS[network];
  if (same(token, COMPOSER_VENUES[network].stable)) return { symbol: sweepOutputToken.symbol, decimals: 6 };
  return { symbol: listed(network).find((t) => same(t.address, token))?.symbol ?? 'token', decimals: 18 };
}

export function showToken(network: NetworkId, token: string, amount: bigint): string {
  const { symbol, decimals } = tokenInfo(network, token);
  return `${formatRawAmount(`${amount}`, decimals, { maxFractionDigits: decimals === 18 ? 6 : 4 })} ${symbol}`;
}

const wanted = (network: NetworkId, want: string): string =>
  want === 'eth' || want === 'stable' ? tokenOf(network, want) : listed(network).find((t) => t.symbol === want)?.address ?? '';

/** What can be done with money that is at `at`. */
export function possible(at: Spot): Draft['kind'][] {
  const kinds: Draft['kind'][] = [];
  if (at.network !== 'stellar') {
    kinds.push('SWAP', 'BUY');
    if (vaultAt(at)) kinds.push('VAULT');
    if (aaveReserve(at.network, at.token === zeroAddress ? COMPOSER_VENUES[at.network].weth : at.token)) kinds.push('LEND');
  }
  if (assetOf(at)) kinds.push('BRIDGE');
  return kinds;
}

/** The steps to run, and where the money is before each one and after the last (`spots` is one longer). */
export function resolve(from: Spot, drafts: readonly Draft[]): { steps: Step[]; spots: Spot[] } {
  const spots: Spot[] = [from];
  const steps = drafts.map((d, i): Step => {
    const at = spots[i];
    spots.push(at);
    switch (d.kind) {
      case 'SWAP': {
        const token = wanted(at.network, d.want);
        spots[i + 1] = { ...at, token };
        return { kind: 'SWAP', token: token as Hex, symbol: d.want === 'eth' ? 'ETH' : d.want === 'stable' ? tokenInfo(at.network, token).symbol : d.want };
      }
      case 'BUY': {
        const tokens = listed(at.network).filter((t) => d.symbols.includes(t.symbol));
        const each = Math.floor(10_000 / (tokens.length || 1));
        return { kind: 'BUY', shareBps: d.share * 100, tokens: tokens.map((t, j) => ({ address: t.address, symbol: t.symbol, weightBps: j === 0 ? 10_000 - each * (tokens.length - 1) : each })) };
      }
      case 'LEND':
        return { kind: 'LEND', shareBps: d.share * 100 };
      case 'VAULT':
        return { kind: 'VAULT', shareBps: d.share * 100, vault: vaultAt(at)?.address ?? YIELD_VAULTS.find((v) => v.chain === at.network)?.address ?? zeroAddress };
      case 'BRIDGE':
        spots[i + 1] = { network: d.to, token: tokenOf(d.to, d.asset) };
        return { kind: 'BRIDGE', to: d.to, asset: d.asset };
    }
  });
  return { steps, spots };
}

/** A sensible first setting for a new step on money that is at `at`. */
export function fresh(kind: Draft['kind'], at: Spot): Draft {
  switch (kind) {
    case 'SWAP':
      return { kind, want: at.token === zeroAddress ? 'stable' : 'eth' };
    case 'BUY':
      return { kind, symbols: listed(at.network).map((t) => t.symbol), share: 100 };
    case 'BRIDGE':
      return { kind, to: at.network === 'base' ? 'arbitrum' : 'base', asset: assetOf(at) ?? 'stable' };
    default:
      return { kind, share: 100 };
  }
}

/** Adds a step. When the last one spends everything, it leaves half for the new one. */
export function append(from: Spot, drafts: readonly Draft[], kind: Draft['kind']): Draft[] {
  const at = resolve(from, drafts).spots[drafts.length];
  const kept = drafts.map((d, i) => (i === drafts.length - 1 && 'share' in d && d.share === 100 ? { ...d, share: 50 } : d));
  return [...kept, fresh(kind, at)];
}
