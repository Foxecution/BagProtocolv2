import { erc20Abi, type Hex, type PublicClient } from 'viem';
import type { BagChain } from '@/lib/config/chains';
import { aaveMarket } from '@/lib/lending/aave-markets';
import { decodeReserveConfig, supplyApyPercent, supplyRoomRaw, valueOfScaled } from '@/lib/lending/aave-math';
import { AAVE_POOL_ABI, ATOKEN_ABI } from '@/lib/lending/aave-pool';
import { ERC4626_ABI } from '@/lib/yield/abi';
import type { Arm, TokenInfo } from './catalog';
import type { Position, PositionArm } from './ledger';

// What the wallet really holds, set against what the positions say. The chain always wins.

const ZERO = BigInt(0);
/** Rounding between the record and the chain, in the smallest units. */
const DUST = BigInt(20);

type Reader = Pick<PublicClient, 'readContract'>;
type LendingArm = Exclude<Arm, { kind: 'BASKET' }>;

export interface ArmHoldings {
  units: bigint;
  /** What the units are worth in the lent token now. */
  lentValue: bigint;
  /** This position owns every unit the wallet has, so "everything" is safe to ask for. */
  ownsAllUnits: boolean;
  tokens: Record<string, bigint>;
}

export interface Holdings {
  arms: Record<string, ArmHoldings>;
  /** False when the wallet holds less than the positions say: tokens were moved elsewhere, so profit is unknown. */
  complete: boolean;
}

export async function aaveStatus(client: Reader, chain: BagChain, asset: TokenInfo): Promise<{ open: boolean; room: bigint | null; apyPercent: number }> {
  const market = aaveMarket(chain);
  const reserve = market?.reserves.find((r) => r.asset.toLowerCase() === asset.address.toLowerCase());
  if (!market || !reserve) return { open: false, room: ZERO, apyPercent: 0 };
  const [data, supplied] = await Promise.all([
    client.readContract({ address: market.pool, abi: AAVE_POOL_ABI, functionName: 'getReserveData', args: [reserve.asset] }),
    client.readContract({ address: reserve.aToken, abi: ATOKEN_ABI, functionName: 'totalSupply' }),
  ]);
  const config = decodeReserveConfig(data.configuration);
  return {
    open: config.active && !config.frozen && !config.paused && data.aTokenAddress.toLowerCase() === reserve.aToken.toLowerCase(),
    // Aave counts the interest it owes its own treasury against the cap too.
    room: supplyRoomRaw(config, reserve.decimals, supplied + valueOfScaled(data.accruedToTreasury, data.liquidityIndex)),
    apyPercent: supplyApyPercent(data.currentLiquidityRate),
  };
}

const unitToken = (arm: LendingArm): Hex => (arm.kind === 'AAVE' ? arm.aToken : arm.vault);

export const readUnits = (client: Reader, arm: LendingArm, owner: Hex): Promise<bigint> =>
  arm.kind === 'AAVE'
    ? client.readContract({ address: arm.aToken, abi: ATOKEN_ABI, functionName: 'scaledBalanceOf', args: [owner] })
    : client.readContract({ address: arm.vault, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });

async function valueOf(client: Reader, chain: BagChain, arm: LendingArm, units: bigint): Promise<bigint> {
  if (units === ZERO) return ZERO;
  if (arm.kind === 'VAULT') return client.readContract({ address: arm.vault, abi: ERC4626_ABI, functionName: 'convertToAssets', args: [units] });
  const index = await client.readContract({ address: aaveMarket(chain)!.pool, abi: AAVE_POOL_ABI, functionName: 'getReserveNormalizedIncome', args: [arm.asset.address] });
  return valueOfScaled(units, index);
}

/** Every claim the positions make, by token (plain tokens) and by lending token (units). */
function claims(positions: readonly Position[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (k: string, n: bigint) => out.set(k, (out.get(k) ?? ZERO) + n);
  for (const p of positions)
    for (const a of p.arms) {
      for (const [t, n] of Object.entries(a.tokens)) add(t, n);
      if (a.arm.kind !== 'BASKET' && a.units > ZERO) add(`units:${unitToken(a.arm).toLowerCase()}`, a.units);
    }
  return out;
}

/** What `position` can really use: its record, cut down in proportion when the wallet holds less than all positions claim. */
export async function readHoldings(client: Reader, owner: Hex, position: Position, all: readonly Position[]): Promise<Holdings> {
  const claimed = claims(all.filter((p) => p.chain === position.chain));
  const balances = new Map<string, bigint>();
  const lending = new Map<string, LendingArm>();
  for (const a of position.arms) if (a.arm.kind !== 'BASKET' && a.units > ZERO) lending.set(`units:${unitToken(a.arm).toLowerCase()}`, a.arm);
  const tokens = [...new Set(position.arms.flatMap((a) => Object.keys(a.tokens)))];
  await Promise.all([
    ...tokens.map(async (t) => balances.set(t, await client.readContract({ address: t as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }))),
    ...[...lending].map(async ([k, arm]) => balances.set(k, await readUnits(client, arm, owner))),
  ]);
  let complete = true;
  const usable = (k: string, mine: bigint): bigint => {
    const want = claimed.get(k) ?? mine;
    const have = balances.get(k) ?? ZERO;
    if (have >= want) return mine;
    if (have + DUST < want) complete = false;
    return (mine * have) / want;
  };
  const arms = await Promise.all(
    position.arms.map(async (a: PositionArm): Promise<[string, ArmHoldings]> => {
      const held: ArmHoldings = { units: ZERO, lentValue: ZERO, ownsAllUnits: false, tokens: Object.fromEntries(Object.entries(a.tokens).map(([t, n]) => [t, usable(t, n)])) };
      if (a.arm.kind !== 'BASKET' && a.units > ZERO) {
        const k = `units:${unitToken(a.arm).toLowerCase()}`;
        held.units = usable(k, a.units);
        held.lentValue = await valueOf(client, position.chain, a.arm, held.units);
        held.ownsAllUnits = (balances.get(k) ?? ZERO) <= held.units + DUST;
      }
      return [a.arm.id, held];
    })
  );
  return { arms: Object.fromEntries(arms), complete };
}

/** Lending in the wallet that no position accounts for, for example after switching browsers. */
export async function unrecordedLending(client: Reader, chain: BagChain, owner: Hex, arms: readonly Arm[], positions: readonly Position[]): Promise<{ arm: LendingArm; units: bigint; value: bigint }[]> {
  const claimed = claims(positions.filter((p) => p.chain === chain));
  const found = await Promise.all(
    arms.map(async (arm) => {
      if (arm.kind === 'BASKET') return null;
      const units = (await readUnits(client, arm, owner)) - (claimed.get(`units:${unitToken(arm).toLowerCase()}`) ?? ZERO);
      const value = units > DUST ? await valueOf(client, chain, arm, units) : ZERO;
      return value > DUST ? { arm, units, value } : null;
    })
  );
  return found.filter((f) => f !== null);
}
