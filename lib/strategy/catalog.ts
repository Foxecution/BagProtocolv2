import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { TEST_STOCKS } from '@/lib/config/test-tokens';
import { YIELD_VAULTS } from '@/lib/config/yield-vaults';
import { aaveMarket } from '@/lib/lending/aave-markets';

// -----------------------------------------------------------------------------
// The arms a strategy can put money into on each EVM test network, and the ready-made
// mixes of them. Every address comes from the app's own pinned lists. docs/OCTOPUS.md.
// -----------------------------------------------------------------------------

type Hex = `0x${string}`;

export interface TokenInfo {
  address: Hex;
  symbol: string;
  decimals: number;
}

export type Arm = { id: string; name: string } & (
  | { kind: 'BASKET'; tokens: (TokenInfo & { weightBps: number })[] }
  | { kind: 'AAVE'; asset: TokenInfo; aToken: Hex }
  | { kind: 'VAULT'; asset: TokenInfo; vault: Hex }
);

export interface WeightedArm {
  arm: Arm;
  weightBps: number;
}

export interface StrategyPreset {
  id: string;
  name: string;
  blurb: string;
  /** Arm id to share, in whole percent. */
  mix: Record<string, number>;
}

/** Aave's Base Sepolia market has only its own test USDC, which nothing trades, so WETH is the arm there. */
const AAVE_ARM_ASSET: Partial<Record<BagChain, string>> = { base: 'WETH', arbitrum: 'USDC' };

export const STOCKS_ARM = 'stocks';
export const AAVE_ARM = 'aave';
export const VAULT_ARM = 'vault';

export function builtInArms(chain: BagChain): Arm[] {
  const arms: Arm[] = [];
  const stocks = TEST_STOCKS.filter((t) => t.chain === chain);
  arms.push({
    id: STOCKS_ARM,
    name: 'Test stocks basket',
    kind: 'BASKET',
    tokens: stocks.map(({ address, symbol, decimals }, i) => ({ address, symbol, decimals, weightBps: i === 0 ? 3334 : 3333 })),
  });
  const reserve = aaveMarket(chain)?.reserves.find((r) => r.symbol === AAVE_ARM_ASSET[chain]);
  if (reserve) arms.push({ id: AAVE_ARM, name: `Aave ${reserve.symbol}`, kind: 'AAVE', asset: { address: reserve.asset, symbol: reserve.symbol, decimals: reserve.decimals }, aToken: reserve.aToken });
  for (const v of YIELD_VAULTS) if (v.chain === chain) arms.push({ id: VAULT_ARM, name: v.name, kind: 'VAULT', asset: v.asset, vault: v.address });
  return arms;
}

/** `full`: arms that take no deposits right now. Their share goes to the vault instead. */
export function presetsFor(chain: BagChain, full: readonly string[] = []): StrategyPreset[] {
  const aave = builtInArms(chain).some((a) => a.id === AAVE_ARM) && !full.includes(AAVE_ARM);
  const lend = (total: number): Record<string, number> => (aave ? { [AAVE_ARM]: total / 2, [VAULT_ARM]: total / 2 } : { [VAULT_ARM]: total });
  return [
    { id: 'steady', name: 'Steady', blurb: 'Mostly lending, a small part in stocks.', mix: { [STOCKS_ARM]: 20, ...lend(80) } },
    { id: 'octopus', name: 'Octopus', blurb: 'Spread over every arm that is open on this network.', mix: { [STOCKS_ARM]: 40, ...lend(60) } },
    { id: 'growth', name: 'Growth', blurb: 'Mostly stocks, a small part earning interest.', mix: { [STOCKS_ARM]: 80, ...lend(20) } },
  ];
}

/** A published Bag as an arm, or null when BAG cannot buy all of it on `chain`. */
export function bagArm(chain: BagChain, bag: { id: string; name: string; composition: { symbol: string; address?: string; decimals?: number; weightBps?: number }[] }): Arm | null {
  const tokens = bag.composition.map((p) => ({ address: p.address as Hex, symbol: p.symbol, decimals: p.decimals ?? 18, weightBps: p.weightBps ?? 0 }));
  const sound = tokens.length > 0 && tokens.every((t) => /^0x[0-9a-fA-F]{40}$/.test(t.address ?? '') && t.weightBps > 0) && tokens.reduce((s, t) => s + t.weightBps, 0) === 10000;
  return sound && BAG_CHAINS[chain] ? { id: `bag:${bag.id}`, name: bag.name, kind: 'BASKET', tokens } : null;
}
