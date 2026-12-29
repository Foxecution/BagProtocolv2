// Aave V3 arithmetic, exact integers. A deposit is a number of "scaled" units;
// its value is scaled × liquidity index, and the index only grows (the yield).

export const RAY = BigInt(10) ** BigInt(27);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/** Scaled units a deposit mints. Aave rounds them down. */
export const scaledFromSupply = (amount: bigint, index: bigint): bigint => (amount * RAY) / index;

/** Scaled units a withdrawal burns. Aave rounds them up. */
export const scaledFromWithdraw = (amount: bigint, index: bigint): bigint => (amount * RAY + index - ONE) / index;

/** What scaled units are worth in the underlying token at `index`. */
export const valueOfScaled = (scaled: bigint, index: bigint): bigint => (scaled * index) / RAY;

export interface ReserveConfig {
  active: boolean;
  frozen: boolean;
  paused: boolean;
  /** Whole tokens; 0 means no cap. */
  supplyCap: bigint;
}

/** The parts of Aave's packed reserve configuration a depositor needs. */
export function decodeReserveConfig(bits: bigint): ReserveConfig {
  const flag = (n: number) => ((bits >> BigInt(n)) & ONE) === ONE;
  return { active: flag(56), frozen: flag(57), paused: flag(60), supplyCap: (bits >> BigInt(116)) & ((ONE << BigInt(36)) - ONE) };
}

/** Room left under the supply cap in raw units; null when there is no cap. */
export function supplyRoomRaw(cfg: ReserveConfig, decimals: number, suppliedRaw: bigint): bigint | null {
  if (cfg.supplyCap === ZERO) return null;
  const cap = cfg.supplyCap * BigInt(10) ** BigInt(decimals);
  return cap > suppliedRaw ? cap - suppliedRaw : ZERO;
}

/** Yearly yield in percent, from Aave's per-second-compounded rate (ray). */
export const supplyApyPercent = (rateRay: bigint): number => Math.expm1(Number(rateRay) / 1e27) * 100;

/** Below this a deposit is offered but not preselected: it would earn next to nothing for the gas and the risk. */
export const WORTHWHILE_APY_PERCENT = 0.1;

export interface AaveFlow {
  bagId: string;
  asset: string;
  kind: 'SUPPLY' | 'WITHDRAW';
  amountRaw: bigint;
  /** Liquidity index the pool used for this event. */
  index: bigint;
}

export interface BagDeposit {
  /** Current value in the underlying token, yield included. */
  valueRaw: bigint;
  suppliedRaw: bigint;
  withdrawnRaw: bigint;
  /** valueRaw + withdrawnRaw − suppliedRaw; null when the chain and BAG's records disagree. */
  earnedRaw: bigint | null;
}

/**
 * One Bag's deposit of one asset, from the recorded pool events and the wallet's
 * aToken units. The wallet may hold more (another Bag's deposit, or one made
 * elsewhere): that never counts as this Bag's yield. If it holds less than was
 * recorded, aTokens left outside BAG: the value is scaled down to what is there
 * and the yield is reported as unknown.
 */
export function bagDeposit(flows: AaveFlow[], bagId: string, asset: string, walletScaled: bigint, index: bigint): BagDeposit {
  const mine = { scaled: ZERO, supplied: ZERO, withdrawn: ZERO };
  let total = ZERO;
  let events = 0;
  const perBag = new Map<string, bigint>();
  for (const f of flows) {
    if (f.asset.toLowerCase() !== asset.toLowerCase()) continue;
    events++;
    const s = f.kind === 'SUPPLY' ? scaledFromSupply(f.amountRaw, f.index) : -scaledFromWithdraw(f.amountRaw, f.index);
    perBag.set(f.bagId, (perBag.get(f.bagId) ?? ZERO) + s);
    if (f.bagId !== bagId) continue;
    if (f.kind === 'SUPPLY') mine.supplied += f.amountRaw;
    else mine.withdrawn += f.amountRaw;
  }
  const tolerance = BigInt(events);
  for (const [id, s] of perBag) {
    const clean = s <= tolerance ? ZERO : s; // what rounding leaves behind after a full withdrawal
    total += clean;
    if (id === bagId) mine.scaled = clean;
  }
  const consistent = total <= walletScaled + tolerance;
  if (!consistent) mine.scaled = (mine.scaled * walletScaled) / total;
  else if (mine.scaled > walletScaled) mine.scaled = walletScaled;
  const valueRaw = valueOfScaled(mine.scaled, index);
  const earned = valueRaw + mine.withdrawn - mine.supplied;
  return {
    valueRaw,
    suppliedRaw: mine.supplied,
    withdrawnRaw: mine.withdrawn,
    // Rounding can cost a deposit a unit or two right after it is made; that is not a loss.
    earnedRaw: !consistent ? null : earned < ZERO && earned >= -(tolerance + BigInt(2)) ? ZERO : earned,
  };
}
