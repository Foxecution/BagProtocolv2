import { createPublicClient, http, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { routeSearch, type ComposeDeps } from '@/lib/bag-composer/compose';
import { ownComposerAddress } from '@/lib/bag-composer/config';
import { fromBigJson, toBigJson } from '@/lib/automation/json';
import { getBrowserWalletClientForChain, sendComposerTransaction, simulateTransactionOnChain } from '@/lib/blockchain/wallet-client';
import { BatchUnsupportedError, sendAtomicCalls, walletSupportsAtomicBatch } from '@/lib/blockchain/wallet-sweep-client';
import { deployedAddress } from '@/lib/config/deployments';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { getEthereumProvider } from '@/lib/wallet/eth-provider';
import type { Position } from './ledger';
import type { StrategyCall } from './plan';

// Browser side of Octopus. Quotes and reads use the chain's public node; only the user's wallet signs.
// Nothing here needs BAG's server or database, so it works on a deployment that has neither.

const clients = new Map<BagChain, PublicClient>();

/** BagSteps, by network: opens a strategy in one transaction. */
const STEPS_ENV: Record<BagChain, string | undefined> = {
  robinhood: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_ROBINHOOD_TESTNET,
  base: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_BASE_TESTNET,
  arbitrum: process.env.NEXT_PUBLIC_BAG_STEPS_ADDRESS_ARBITRUM_TESTNET,
};

export function strategyDeps(chain: BagChain): ComposeDeps & { steps: Hex | null } {
  const composer = ownComposerAddress(chain);
  if (!composer) throw new Error(`Trading is not set up on ${BAG_CHAINS[chain].name}.`);
  let client = clients.get(chain);
  if (!client) {
    client = createPublicClient({ chain: BAG_CHAINS[chain].viemChain, transport: http(BAG_CHAINS[chain].publicRpcUrls[0], { retryCount: 4 }) }) as PublicClient;
    clients.set(chain, client);
  }
  // The second price opinion lives on the server; the pools' own round trip still guards every swap.
  return { client, composer, steps: deployedAddress('steps', chain, STEPS_ENV[chain]), search: routeSearch(chain, client), now: Date.now, referenceImpactBps: async () => null };
}

const storageKey = (chain: BagChain, owner: string) => `bag-protocol:octopus:${chain}:${owner.toLowerCase()}`;

export function loadPositions(chain: BagChain, owner: string): Position[] {
  try {
    const saved = window.localStorage.getItem(storageKey(chain, owner));
    const list = saved ? fromBigJson<Position[]>(saved) : [];
    return Array.isArray(list) ? list.filter((p) => p && p.chain === chain && Array.isArray(p.arms)) : [];
  } catch {
    return [];
  }
}

/** False when this browser refuses to store it. */
export function savePositions(chain: BagChain, owner: string, positions: Position[]): boolean {
  try {
    window.localStorage.setItem(storageKey(chain, owner), toBigJson(positions));
    return true;
  } catch {
    return false;
  }
}

export interface SendProgress {
  /** Before each request to the wallet. `total` is 1 when everything goes in one confirmation. */
  onStep: (label: string, index: number, total: number) => void;
  /** After each confirmed transaction, so what already happened is recorded even if a later one is refused. */
  onReceipt: (receipt: TransactionReceipt) => void;
  /** As soon as the last transaction is sent, before it is confirmed, so it can be followed after a reload. */
  onLastSent?: (hash: Hex) => void;
}

export class TransactionRevertedError extends Error {
  constructor() {
    super('The transaction failed on chain. Nothing in it took effect.');
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A node behind a balancer may not have seen the previous transaction yet, so a failed check is repeated before it counts. */
async function checked(owner: string, chainId: number, call: StrategyCall, retries: number): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await simulateTransactionOnChain(owner, chainId, { to: call.to, data: call.data, value: call.value.toString() }, 'step');
    } catch (err) {
      if (i >= retries) throw err;
      await pause(2_000);
    }
  }
}

/** One confirmation for all calls when the wallet can batch, else one per call, in order. */
export async function sendCalls(chain: BagChain, owner: Hex, calls: StrategyCall[], progress: SendProgress, options: { batch?: boolean } = {}): Promise<Hex> {
  const { chainId } = BAG_CHAINS[chain];
  const { client } = strategyDeps(chain);
  const confirmed = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new TransactionRevertedError();
    progress.onReceipt(receipt);
    return hash;
  };
  await getBrowserWalletClientForChain(owner, chainId); // switches the network first
  const provider = getEthereumProvider();
  if (!provider) throw new Error('No wallet found. Connect a wallet first.');

  if (options.batch !== false && calls.length > 1 && (await walletSupportsAtomicBatch(provider, owner, chainId))) {
    progress.onStep('Confirm everything once', 1, 1);
    let hash: Hex | null = null;
    try {
      hash = await sendAtomicCalls(provider, owner, chainId, calls.map((c) => ({ to: c.to, data: c.data, value: `0x${c.value.toString(16)}` as Hex })), 'strategy');
    } catch (err) {
      if (!(err instanceof BatchUnsupportedError)) throw err;
      // The wallet said it can batch and then refused: one at a time instead.
    }
    if (hash) {
      progress.onLastSent?.(hash);
      return confirmed(hash);
    }
  }

  let last: Hex | null = null;
  for (const [i, call] of calls.entries()) {
    progress.onStep(call.label, i + 1, calls.length);
    await checked(owner, chainId, call, i === 0 ? 0 : 4);
    const hash = await sendComposerTransaction(owner, { to: call.to, data: call.data, value: call.value.toString(), chainId });
    if (i === calls.length - 1) progress.onLastSent?.(hash);
    last = await confirmed(hash);
  }
  if (!last) throw new Error('Nothing to send.');
  return last;
}
