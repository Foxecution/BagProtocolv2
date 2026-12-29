import { createPublicClient, http, type Hex } from 'viem';
import { BAG_CHAINS } from '@/lib/config/chains';
import type { YieldVault } from '@/lib/config/yield-vaults';
import { ensureErc20AllowanceOnChain, getBrowserWalletClientForChain, sendComposerTransaction, simulateTransactionOnChain } from '@/lib/blockchain/lifi-wallet-client';
import { ERC4626_ABI } from './abi';
import type { SignedYieldAuthorization } from './keeper-hook';
import { yieldAuthorizationForDca, yieldTypedData } from './terms';
import { buildVaultDeposit, buildVaultWithdraw, readVaultPosition, type VaultPosition, type VaultTransaction } from './position';

// Browser side of idle yield. Reads use the chain's public RPC; only the user's wallet signs.

export type VaultStep = 'approving' | 'checking' | 'signing' | 'confirming';

const reader = (vault: YieldVault) =>
  createPublicClient({ chain: BAG_CHAINS[vault.chain].viemChain, transport: http(BAG_CHAINS[vault.chain].publicRpcUrls[0]) });

export const loadVaultPosition = (vault: YieldVault, owner: string): Promise<VaultPosition> => readVaultPosition(reader(vault), vault, owner as Hex);

async function send(vault: YieldVault, owner: string, tx: VaultTransaction, what: string, onStep: (s: VaultStep) => void): Promise<Hex> {
  const { chainId } = BAG_CHAINS[vault.chain];
  onStep('checking');
  await simulateTransactionOnChain(owner, chainId, tx, what);
  onStep('signing');
  const hash = await sendComposerTransaction(owner, { ...tx, chainId });
  onStep('confirming');
  const receipt = await reader(vault).waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`The ${what} failed on-chain. Your money did not move.`);
  return hash;
}

export async function depositToVault(vault: YieldVault, owner: string, amount: bigint, onStep: (s: VaultStep) => void): Promise<Hex> {
  const tx = await buildVaultDeposit(reader(vault), vault, owner as Hex, amount);
  onStep('approving');
  await ensureErc20AllowanceOnChain(owner, BAG_CHAINS[vault.chain].chainId, vault.asset.address, vault.address, amount.toString());
  return send(vault, owner, tx, 'deposit', onStep);
}

export async function withdrawFromVault(vault: YieldVault, owner: string, position: VaultPosition, amount: bigint, onStep: (s: VaultStep) => void): Promise<Hex> {
  return send(vault, owner, buildVaultWithdraw(vault, owner as Hex, position, amount), 'withdrawal', onStep);
}

/**
 * Lets the DCA keeper fund one plan from the vault: approves the shares today's price needs for the
 * whole budget (a rising price needs fewer), then asks the wallet to sign the limits. Hand the
 * result to the keeper with the plan (`dca-keeper-worker.ts add-yield`).
 */
export async function authorizeYieldForDca(input: {
  vault: YieldVault;
  owner: string;
  topUp: Hex;
  keeper: Hex;
  schedule: { amountPerRun: bigint; totalBudget: bigint; expiresAt: bigint };
}): Promise<SignedYieldAuthorization> {
  const { vault, topUp, schedule } = input;
  const owner = input.owner as Hex;
  const { chainId } = BAG_CHAINS[vault.chain];
  const read = { address: vault.address, abi: ERC4626_ABI } as const;
  const client = reader(vault);
  const [assetsPerShare, shares] = await Promise.all([
    client.readContract({ ...read, functionName: 'convertToAssets', args: [BigInt(10) ** BigInt(vault.shareDecimals)] }),
    client.readContract({ ...read, functionName: 'previewWithdraw', args: [schedule.totalBudget] }),
  ]);
  const authorization = yieldAuthorizationForDca({
    owner, vault: vault.address, asset: vault.asset.address, allowedCaller: input.keeper, schedule, assetsPerShare,
    nonce: BigInt(Date.now()),
  });
  await ensureErc20AllowanceOnChain(owner, chainId, vault.address, topUp, shares.toString());
  const wallet = await getBrowserWalletClientForChain(owner, chainId);
  const signature = await wallet.signTypedData({ account: owner, ...yieldTypedData(authorization, { chainId, topUp }) });
  return { authorization, signature };
}
