import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, isAddress, type Hex } from 'viem';
import { YIELD_VAULTS, yieldVaultFor } from '@/lib/config/yield-vaults';
import { BAG_CHAINS } from '@/lib/config/chains';
import { ERC4626_ABI } from '../abi';
import { createYieldBeforeRun, type TopUpOutcome } from '../keeper-hook';
import { buildVaultDeposit, buildVaultWithdraw, readVaultPosition } from '../position';
import { estimateIdleYield, yieldAuthorizationForDca } from '../terms';

const n = BigInt;
const OWNER = '0x1111111111111111111111111111111111111111' as Hex;
const vault = YIELD_VAULTS.find((v) => v.chain === 'base')!;

const reader = (values: Record<string, unknown>) => ({ readContract: vi.fn(async ({ functionName }: any) => values[functionName]) });

describe('vault list', () => {
  it('has checksummed addresses and the chain’s own stablecoin', () => {
    for (const v of YIELD_VAULTS) {
      expect(isAddress(v.address, { strict: true })).toBe(true);
      expect(v.asset).toEqual(BAG_CHAINS[v.chain].sweepOutputToken);
      expect(v.risks.length).toBeGreaterThan(0);
    }
    expect(yieldVaultFor('base', vault.asset.address.toLowerCase())).toBe(vault);
    expect(yieldVaultFor('arbitrum', vault.asset.address)).toBeUndefined();
  });
});

describe('yieldAuthorizationForDca', () => {
  const schedule = { amountPerRun: n(100), totalBudget: n(1000), expiresAt: n(99) };
  const input = { owner: OWNER, vault: vault.address, asset: vault.asset.address, allowedCaller: OWNER, schedule, assetsPerShare: n(1_050_000), nonce: n(7) };
  it('takes its limits from the plan', () => {
    expect(yieldAuthorizationForDca(input)).toMatchObject({ maxBalanceAfter: n(100), maxTotalAssets: n(1000), expiresAt: n(99), minAssetsPerShare: n(1_039_500), nonce: n(7) });
  });
  it('refuses to build terms without a price floor or a budget', () => {
    expect(() => yieldAuthorizationForDca({ ...input, assetsPerShare: n(0) })).toThrow(/share price/);
    expect(() => yieldAuthorizationForDca({ ...input, maxLossBps: 10_000 })).toThrow(/maxLossBps/);
    expect(() => yieldAuthorizationForDca({ ...input, schedule: { ...schedule, amountPerRun: n(0) } })).toThrow(/budget/);
  });
});

describe('estimateIdleYield', () => {
  const plan = { amountPerRunUsd: 100, runs: 12, periodSeconds: 7 * 86_400, annualRate: 0.04, setupCostUsd: 0.05, topUpCostUsd: 0.02 };
  it('adds up the waiting time of each run', () => {
    // 100 × 4% × (0+1+…+11 = 66 weeks) / 365 days
    const r = estimateIdleYield(plan);
    expect(r.interestUsd).toBeCloseTo((100 * 0.04 * 66 * 7) / 365, 9);
    expect(r.costUsd).toBeCloseTo(0.29, 9);
    expect(r.worthIt).toBe(true);
  });
  it('says no when gas eats the interest', () => {
    expect(estimateIdleYield({ ...plan, amountPerRunUsd: 5 }).worthIt).toBe(false);
  });
});

describe('vault transactions', () => {
  it('reads a position without asking the price of zero shares', async () => {
    const c = reader({ balanceOf: n(0) });
    expect(await readVaultPosition(c, vault, OWNER)).toEqual({ idle: n(0), shares: n(0), value: n(0) });
    expect(c.readContract).toHaveBeenCalledTimes(2);
  });
  it('deposits to the owner, and refuses a wrong token or a bad share price', async () => {
    const ok = { asset: vault.asset.address, previewDeposit: n(5), convertToAssets: n(999_999) };
    const tx = await buildVaultDeposit(reader(ok), vault, OWNER, n(1_000_000));
    expect(tx.to).toBe(vault.address);
    expect(decodeFunctionData({ abi: ERC4626_ABI, data: tx.data })).toEqual({ functionName: 'deposit', args: [n(1_000_000), OWNER] });
    await expect(buildVaultDeposit(reader({ ...ok, asset: OWNER }), vault, OWNER, n(1_000_000))).rejects.toThrow(/expected token/);
    await expect(buildVaultDeposit(reader({ ...ok, convertToAssets: n(990_000) }), vault, OWNER, n(1_000_000))).rejects.toThrow(/credit less/);
  });
  it('redeems shares for a full exit, withdraws an exact amount otherwise, always to the owner', () => {
    const p = { idle: n(0), shares: n(77), value: n(100) };
    expect(decodeFunctionData({ abi: ERC4626_ABI, data: buildVaultWithdraw(vault, OWNER, p, n(100)).data })).toEqual({ functionName: 'redeem', args: [n(77), OWNER, OWNER] });
    expect(decodeFunctionData({ abi: ERC4626_ABI, data: buildVaultWithdraw(vault, OWNER, p, n(40)).data })).toEqual({ functionName: 'withdraw', args: [n(40), OWNER, OWNER] });
    expect(() => buildVaultWithdraw(vault, OWNER, p, n(101))).toThrow(/more than/);
  });
});

describe('keeper hook', () => {
  const input = { authorizationId: '0x01' as Hex, owner: OWNER, inputToken: vault.asset.address, amountPerRun: n(100), balance: n(0) };
  const authorization = yieldAuthorizationForDca({ owner: OWNER, vault: vault.address, asset: vault.asset.address, allowedCaller: OWNER, schedule: { amountPerRun: n(100), totalBudget: n(100), expiresAt: n(9) }, assetsPerShare: n(1000), nonce: n(0) });
  const make = (over: { authorization?: object; simulate?: () => Promise<any>; find?: () => Promise<any> } = {}) => {
    const seen: TopUpOutcome[] = [];
    const writeContract = vi.fn(async () => '0xabc' as Hex);
    const hook = createYieldBeforeRun({
      topUp: OWNER,
      clients: {
        publicClient: { simulateContract: over.simulate ?? (async () => ({ request: {} })), waitForTransactionReceipt: async () => ({ status: 'success' }) },
        walletClient: { writeContract },
      },
      store: { find: over.find ?? (async () => ({ authorization: { ...authorization, ...over.authorization }, signature: '0x' as Hex })) },
      onOutcome: (_i, o) => void seen.push(o),
    });
    return { hook, seen, writeContract };
  };
  it('never sends for another owner’s or token’s authorization', async () => {
    const t = make({ authorization: { owner: vault.address } });
    await t.hook(input);
    expect(t.seen[0].result).toBe('MISMATCH');
    expect(t.writeContract).not.toHaveBeenCalled();
  });
  it('sends nothing when the simulation fails, and leaks no RPC URL', async () => {
    const t = make({ simulate: () => Promise.reject(Object.assign(new Error('x'), { shortMessage: 'HTTP failed https://rpc.example/secret-key' })) });
    await t.hook(input);
    expect(t.seen[0]).toEqual({ result: 'FAILED', detail: 'HTTP failed <url>' });
    expect(t.writeContract).not.toHaveBeenCalled();
  });
  it('does not throw when the store is down', async () => {
    const t = make({ find: () => Promise.reject(new Error('db')) });
    await expect(t.hook(input)).resolves.toBeUndefined();
    expect(t.seen[0].result).toBe('FAILED');
  });
});
