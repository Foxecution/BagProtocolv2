import { BagClient, BagError, StrategyClient, formatUnits } from '@bagprotocol/stellar';
import { STELLAR, STELLAR_CASH } from '@/lib/config/stellar';

// The clients of BAG's Stellar contracts. This module pulls in the Stellar SDK (large): import it only from
// components loaded with next/dynamic, or from the server.

export const bagClient = new BagClient({
  rpcUrl: STELLAR.rpcUrl,
  networkPassphrase: STELLAR.networkPassphrase,
  registry: STELLAR.registry,
  composer: STELLAR.composer,
  arrival: STELLAR.arrival,
  venues: [STELLAR.venue.address],
  hubs: [STELLAR_CASH.address],
});

export const strategyClient = new StrategyClient(bagClient, STELLAR.strategies.address);

/** What went wrong, in words for the user. */
export function explainStellarError(error: unknown): string {
  if (error instanceof BagError) {
    if (error.code === 'SIMULATION_FAILED') return 'The network says this transaction would fail, so it was not sent. Check your balance and get a new quote.';
    if (error.code === 'NO_ROUTE') return 'There is no pool for one of these assets at this amount.';
    if (error.code === 'TRANSACTION_FAILED') return 'The network did not carry out this transaction, so nothing moved. Someone else may have used the same contract while you were signing. Try again.';
    return error.message;
  }
  // The network's own errors are plain objects: { code, message }.
  const message = error instanceof Error ? error.message : ((error as { message?: string } | null)?.message ?? String(error));
  if (/queue full|retry later/i.test(message)) return 'The test network is busy right now. Try again in a moment.';
  return message.includes('Account not found')
    ? 'This account does not exist on testnet yet. Fund it with test XLM in your wallet, then try again.'
    : message;
}

/** A raw amount with up to `digits` decimals; a small amount keeps every digit instead of reading as zero. */
export function showUnits(value: bigint, digits = 4): string {
  const sign = value < 0n ? '−' : '';
  const [whole, fraction = ''] = formatUnits(value < 0n ? -value : value).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ',');
  if (!fraction) return sign + grouped;
  const short = fraction.slice(0, digits);
  return `${sign}${grouped}.${whole === '0' && !Number(short) ? fraction : short}`;
}
