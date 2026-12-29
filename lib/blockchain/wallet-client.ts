'use client';

import { getEthereumProvider } from '@/lib/wallet/eth-provider';
import { createPublicClient, createWalletClient, custom, erc20Abi, type Chain, type WalletClient } from 'viem';
import { BAG_CHAINS, bagChainByChainId } from '@/lib/config/chains';

// -----------------------------------------------------------------------------
// The one place a transaction reaches the user's wallet. Runs in the browser,
// talks only to the connected EIP-1193 provider, and imports nothing from the
// server. No key or credential is read here: every signature comes from the
// wallet's own screen.
// -----------------------------------------------------------------------------

// Chain ids, names, public RPCs and explorers come from lib/config/chains.ts only.
const VIEM_CHAINS_BY_NUMERIC_ID: Record<number, Chain> = Object.fromEntries(Object.values(BAG_CHAINS).map((c) => [c.chainId, c.viemChain]));

function toHexChainId(numericChainId: number): `0x${string}` {
  return `0x${numericChainId.toString(16)}`;
}

/** Throws with a clear, UI-safe message rather than a `window.ethereum` `undefined` TypeError — this file is only ever called after `useWallet().isConnected`/`hasProvider` is already true, so hitting this is a real bug, not an expected path. */
function requireInjectedProvider(): NonNullable<Window['ethereum']> {
  if (!getEthereumProvider()) {
    throw new Error('No wallet extension found. Connect a wallet first.');
  }
  return getEthereumProvider()!;
}

/** Builds a fresh viem `WalletClient` for `walletAddress`, bound to whichever chain the wallet is CURRENTLY on (or `preferredNumericChainId` right after a chain switch, since some wallets fire `eth_chainId` slightly behind `wallet_switchEthereumChain` resolving). */
async function buildWalletClient(walletAddress: string, preferredNumericChainId?: number): Promise<WalletClient> {
  const provider = requireInjectedProvider();
  const numericChainId =
    preferredNumericChainId ?? parseInt((await provider.request({ method: 'eth_chainId' })) as string, 16);
  const chain = VIEM_CHAINS_BY_NUMERIC_ID[numericChainId];
  if (!chain) {
    throw new Error(`Your wallet is on an unsupported network (chain id ${numericChainId}). Switch networks and try again.`);
  }
  return createWalletClient({
    account: walletAddress as `0x${string}`,
    chain,
    transport: custom(provider),
  });
}

/**
 * EIP-3085 parameters to add `numericChainId` to a wallet that does not know it (Rabby and others do not ship
 * Robinhood Chain): the chain's PUBLIC RPC and explorer from lib/config, never a keyed server RPC. Null for a
 * chain BAG does not run on.
 */
export function addEthereumChainParams(numericChainId: number) {
  const c = bagChainByChainId(numericChainId);
  if (!c || c.publicRpcUrls.length === 0) return null;
  return {
    chainId: toHexChainId(numericChainId),
    chainName: c.name,
    nativeCurrency: c.nativeCurrency,
    rpcUrls: [...c.publicRpcUrls],
    blockExplorerUrls: [c.explorerUrl],
  };
}

/** The wallet does not know the chain (EIP-3326 code 4902; some wallets answer -32603 with a message instead). */
export function isUnknownChainError(err: unknown): boolean {
  const code = err && typeof err === 'object' && 'code' in err ? Number((err as { code: unknown }).code) : undefined;
  const nested = err && typeof err === 'object' && 'data' in err ? (err as { data?: { originalError?: { code?: unknown } } }).data?.originalError?.code : undefined;
  if (code === 4902 || Number(nested) === 4902) return true;
  const message = err instanceof Error ? err.message : typeof err === 'object' && err && 'message' in err ? String((err as { message: unknown }).message) : '';
  return /unrecognized chain|unknown chain|chain .*not (been )?added|not added|try adding the chain/i.test(message);
}

/** Asks the wallet to switch to `targetNumericChainId` (EIP-3326), adding the chain first when it does not know it, and returns a client bound to it. */
async function switchChainAndRebuildClient(walletAddress: string, targetNumericChainId: number): Promise<WalletClient> {
  const provider = requireInjectedProvider();
  const rejected = (err: unknown) => err && typeof err === 'object' && 'code' in err && Number((err as { code: unknown }).code) === 4001;
  try {
    await provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: toHexChainId(targetNumericChainId) }],
    });
  } catch (err) {
    if (rejected(err)) throw new Error('Network switch was rejected.');
    const params = isUnknownChainError(err) ? addEthereumChainParams(targetNumericChainId) : null;
    if (!params) throw err instanceof Error ? err : new Error('Could not switch networks.');
    // The wallet does not know the chain yet: offer to add it (most wallets switch to it on approval), then switch.
    try {
      await provider.request({ method: 'wallet_addEthereumChain', params: [params] });
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: params.chainId }] });
    } catch (addErr) {
      if (rejected(addErr)) throw new Error(`Adding ${params.chainName} to your wallet was rejected.`);
      throw addErr instanceof Error ? addErr : new Error(`Could not add ${params.chainName} to your wallet.`);
    }
  }
  return buildWalletClient(walletAddress, targetNumericChainId);
}

/** A wallet client on `numericChainId`, switching the wallet first when it is elsewhere. */
export async function getBrowserWalletClientForChain(walletAddress: string, numericChainId: number): Promise<WalletClient> {
  const provider = requireInjectedProvider();
  const currentChainId = parseInt((await provider.request({ method: 'eth_chainId' })) as string, 16);
  if (currentChainId === numericChainId) {
    return buildWalletClient(walletAddress, numericChainId);
  }
  return switchChainAndRebuildClient(walletAddress, numericChainId);
}

/** Signs and sends one transaction the server already built, on its own chain. */
export async function sendComposerTransaction(
  walletAddress: string,
  tx: { to: string; data: string; value: string; chainId: number }
): Promise<`0x${string}`> {
  const client = await getBrowserWalletClientForChain(walletAddress, tx.chainId);
  if (!client.chain) {
    throw new Error(`Your wallet is on an unsupported network. Switch to chain id ${tx.chainId} and try again.`);
  }

  return client.sendTransaction({
    account: walletAddress as `0x${string}`,
    chain: client.chain,
    to: tx.to as `0x${string}`,
    data: tx.data as `0x${string}`,
    value: BigInt(tx.value),
  });
}

/**
 * Makes sure `spender` may pull `amountRaw` of `token` from the wallet on
 * `numericChainId`, sending an exact-amount `approve` and waiting for its
 * receipt when the current allowance is short. Reads and waits through the
 * wallet's own provider, so it works on whichever chain the wallet is on.
 * Returns the approval tx hash, or null when no approval was needed.
 */
export async function ensureErc20AllowanceOnChain(
  walletAddress: string,
  numericChainId: number,
  token: string,
  spender: string,
  amountRaw: string
): Promise<`0x${string}` | null> {
  const walletClient = await getBrowserWalletClientForChain(walletAddress, numericChainId);
  const publicClient = createPublicClient({ chain: walletClient.chain, transport: custom(requireInjectedProvider()) });
  const owner = walletAddress as `0x${string}`;
  const required = BigInt(amountRaw);
  const current = await publicClient.readContract({
    address: token as `0x${string}`,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, spender as `0x${string}`],
  });
  if (current >= required) return null;
  return approveExactly(walletClient, publicClient, owner, token as `0x${string}`, spender as `0x${string}`, required);
}

async function approveExactly(walletClient: WalletClient, publicClient: { waitForTransactionReceipt(a: { hash: `0x${string}` }): Promise<{ status: string }> }, owner: `0x${string}`, token: `0x${string}`, spender: `0x${string}`, amount: bigint): Promise<`0x${string}`> {
  const hash = await walletClient.writeContract({ account: owner, chain: walletClient.chain, address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('The token approval transaction failed.');
  return hash;
}

/** Lowers an approval to `amountRaw` (usually 0) and waits until the network has it. */
export async function lowerErc20AllowanceOnChain(walletAddress: string, numericChainId: number, token: string, spender: string, amountRaw: bigint): Promise<`0x${string}`> {
  const walletClient = await getBrowserWalletClientForChain(walletAddress, numericChainId);
  const publicClient = createPublicClient({ chain: walletClient.chain, transport: custom(requireInjectedProvider()) });
  return approveExactly(walletClient, publicClient, walletAddress as `0x${string}`, token as `0x${string}`, spender as `0x${string}`, amountRaw);
}

/** Sends a transaction and waits until the network has carried it out. */
export async function sendAndConfirmTransaction(walletAddress: string, tx: { to: string; data: string; value: string; chainId: number }): Promise<`0x${string}`> {
  const hash = await sendComposerTransaction(walletAddress, tx);
  const { chain } = await getBrowserWalletClientForChain(walletAddress, tx.chainId);
  const receipt = await createPublicClient({ chain, transport: custom(requireInjectedProvider()) }).waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('The network refused the transaction. Nothing changed.');
  return hash;
}

/**
 * Dry-runs a transaction through the wallet's own provider (`eth_call` from
 * the wallet's address) so a transaction that would revert is caught before
 * the user signs it and pays gas. Throws with the node's revert reason.
 */
export async function simulateTransactionOnChain(
  walletAddress: string,
  numericChainId: number,
  tx: { to: string; data: string; value: string },
  what = 'purchase'
): Promise<void> {
  const walletClient = await getBrowserWalletClientForChain(walletAddress, numericChainId);
  const publicClient = createPublicClient({ chain: walletClient.chain, transport: custom(requireInjectedProvider()) });
  try {
    await publicClient.call({
      account: walletAddress as `0x${string}`,
      to: tx.to as `0x${string}`,
      data: tx.data as `0x${string}`,
      value: BigInt(tx.value),
    });
  } catch (err) {
    const short = err && typeof err === 'object' && 'shortMessage' in err ? String((err as { shortMessage: unknown }).shortMessage) : null;
    throw new Error(`This ${what} would fail on-chain, so it was not sent (no gas spent). ${short ?? (err instanceof Error ? err.message : String(err))}`);
  }
}
