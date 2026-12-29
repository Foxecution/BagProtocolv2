import { hashTypedData, type Hex } from 'viem';

// The signed limits of contracts/yield/BagYieldTopUp.sol and what they should be for a DCA plan.

export interface YieldAuthorization {
  owner: Hex;
  vault: Hex;
  asset: Hex;
  /** The keeper's address; the owner may always call. */
  allowedCaller: Hex;
  maxBalanceAfter: bigint;
  maxTotalAssets: bigint;
  minAssetsPerShare: bigint;
  validAfter: bigint;
  expiresAt: bigint;
  nonce: bigint;
}

export interface YieldDeployment {
  chainId: number;
  /** BagYieldTopUp */
  topUp: Hex;
}

export const YIELD_TYPES = {
  YieldAuthorization: [
    { name: 'owner', type: 'address' },
    { name: 'vault', type: 'address' },
    { name: 'asset', type: 'address' },
    { name: 'allowedCaller', type: 'address' },
    { name: 'maxBalanceAfter', type: 'uint256' },
    { name: 'maxTotalAssets', type: 'uint256' },
    { name: 'minAssetsPerShare', type: 'uint256' },
    { name: 'validAfter', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export function yieldTypedData(authorization: YieldAuthorization, d: YieldDeployment) {
  return {
    domain: { name: 'BagYieldTopUp', version: '1', chainId: d.chainId, verifyingContract: d.topUp },
    types: YIELD_TYPES,
    primaryType: 'YieldAuthorization' as const,
    message: authorization,
  };
}

export const yieldAuthorizationId = (a: YieldAuthorization, d: YieldDeployment): Hex => hashTypedData(yieldTypedData(a, d));

const BPS = BigInt(10_000);

/**
 * Limits for one DCA plan: the wallet is never topped up above one buy, the total never
 * exceeds the plan's budget, it ends with the plan, and it stops by itself when the vault's
 * share price is more than `maxLossBps` below today's.
 */
export function yieldAuthorizationForDca(input: {
  owner: Hex;
  vault: Hex;
  asset: Hex;
  allowedCaller: Hex;
  schedule: { amountPerRun: bigint; totalBudget: bigint; expiresAt: bigint };
  /** `convertToAssets(10 ** shareDecimals)` read now. */
  assetsPerShare: bigint;
  maxLossBps?: number;
  nonce: bigint;
}): YieldAuthorization {
  const { schedule, maxLossBps = 100 } = input;
  if (!Number.isInteger(maxLossBps) || maxLossBps < 0 || maxLossBps >= 10_000) throw new Error('maxLossBps must be a whole number from 0 to 9999');
  const minAssetsPerShare = (input.assetsPerShare * (BPS - BigInt(maxLossBps))) / BPS;
  if (minAssetsPerShare <= BigInt(0)) throw new Error('The vault share price could not be read');
  if (schedule.amountPerRun <= BigInt(0) || schedule.totalBudget < schedule.amountPerRun) throw new Error('The plan has no budget');
  return {
    owner: input.owner,
    vault: input.vault,
    asset: input.asset,
    allowedCaller: input.allowedCaller,
    maxBalanceAfter: schedule.amountPerRun,
    maxTotalAssets: schedule.totalBudget,
    minAssetsPerShare,
    validAfter: BigInt(0),
    expiresAt: schedule.expiresAt,
    nonce: input.nonce,
  };
}

const YEAR = 365 * 86_400;

/**
 * Is earning yield on this plan worth its gas? Simple interest on each run's money from now
 * until that run. An estimate only: vault rates change daily.
 */
export function estimateIdleYield(input: {
  amountPerRunUsd: number;
  runs: number;
  periodSeconds: number;
  /** Seconds until the first run. */
  firstRunInSeconds?: number;
  /** 0.04 = 4% a year. */
  annualRate: number;
  /** Gas for approve + deposit + share approval, in USD. */
  setupCostUsd: number;
  /** Gas of one top-up, in USD. */
  topUpCostUsd: number;
}): { interestUsd: number; costUsd: number; netUsd: number; worthIt: boolean } {
  const { amountPerRunUsd: a, runs: n, periodSeconds: p, firstRunInSeconds: f = 0 } = input;
  const waitingSeconds = n * f + (p * n * (n - 1)) / 2; // summed over runs
  const interestUsd = (a * input.annualRate * waitingSeconds) / YEAR;
  const costUsd = input.setupCostUsd + n * input.topUpCostUsd;
  // Twice the cost: the rate and the gas price are both guesses.
  return { interestUsd, costUsd, netUsd: interestUsd - costUsd, worthIt: interestUsd > 2 * costUsd };
}
