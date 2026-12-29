import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import type { YieldVault } from '@/lib/config/yield-vaults';
import { ERC4626_ABI } from './abi';

// Reads and transactions for a vault position. Everything goes straight from the user's wallet
// to the vault: no BAG contract touches a deposit or a withdrawal made here.

export interface VaultReader {
  readContract(args: any): Promise<any>;
}

export interface VaultPosition {
  /** Plain tokens in the wallet. */
  idle: bigint;
  shares: bigint;
  /** What the shares are worth now. */
  value: bigint;
}

const ZERO = BigInt(0);
const read = (c: VaultReader, address: Hex, functionName: string, args: unknown[] = []) => c.readContract({ address, abi: ERC4626_ABI, functionName, args });

export async function readVaultPosition(client: VaultReader, vault: YieldVault, owner: Hex): Promise<VaultPosition> {
  const [idle, shares] = (await Promise.all([
    client.readContract({ address: vault.asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    read(client, vault.address, 'balanceOf', [owner]),
  ])) as [bigint, bigint];
  const value = shares === ZERO ? ZERO : ((await read(client, vault.address, 'convertToAssets', [shares])) as bigint);
  return { idle, shares, value };
}

export interface VaultTransaction {
  to: Hex;
  data: Hex;
  value: '0';
}

/**
 * The deposit of `amount`, after checking on chain that the vault is the expected one and that
 * the shares it would give are worth what is paid in (0.1% tolerance).
 */
export async function buildVaultDeposit(client: VaultReader, vault: YieldVault, owner: Hex, amount: bigint): Promise<VaultTransaction> {
  if (amount <= ZERO) throw new Error('Enter an amount above zero.');
  const [asset, shares] = (await Promise.all([read(client, vault.address, 'asset'), read(client, vault.address, 'previewDeposit', [amount])])) as [string, bigint];
  if (asset.toLowerCase() !== vault.asset.address.toLowerCase()) throw new Error('This vault does not hold the expected token, so nothing was sent.');
  const back = (await read(client, vault.address, 'convertToAssets', [shares])) as bigint;
  if (back * BigInt(1000) < amount * BigInt(999)) throw new Error('The vault would credit less than you deposit, so nothing was sent.');
  return { to: vault.address, data: encodeFunctionData({ abi: ERC4626_ABI, functionName: 'deposit', args: [amount, owner] }), value: '0' };
}

/** Withdraws `amount`, or everything (by shares, so no dust stays) when it is the whole position. */
export function buildVaultWithdraw(vault: YieldVault, owner: Hex, position: VaultPosition, amount: bigint): VaultTransaction {
  if (amount <= ZERO) throw new Error('Enter an amount above zero.');
  if (amount > position.value) throw new Error('That is more than you have in the vault.');
  const data =
    amount === position.value
      ? encodeFunctionData({ abi: ERC4626_ABI, functionName: 'redeem', args: [position.shares, owner, owner] })
      : encodeFunctionData({ abi: ERC4626_ABI, functionName: 'withdraw', args: [amount, owner, owner] });
  return { to: vault.address, data, value: '0' };
}
