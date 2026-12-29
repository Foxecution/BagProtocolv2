import 'server-only';
import { hkdfSync } from 'node:crypto';
import { Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { BagError, keypairSigner, type Signer } from '@bagprotocol/stellar';
import { STELLAR_USDC } from '@/lib/bridge-router/assets';
import { failedOnChain, findArrival, outcomeOf, waitingFor, type Delivery, type PaidOn } from '@/lib/stellar/arrival';
import { bagClient } from '@/lib/stellar/client';
import { CHAINS } from '@/packages/stellar-bridge/src/index';

// Brings a payment from Base or Arbitrum in on Stellar and buys the basket it was made for. Anyone may do this: the
// order names its owner and its minimums, so all this account can do is pay the network fee. The SDK refuses to sign
// any call that asks for this account's permission.

/**
 * One account for this server. It holds test lumens for fees only. STELLAR_DELIVERY_SECRET gives it a secret of its own,
 * so changing the sign-in secret keeps the account; without it the account is derived from SESSION_SECRET.
 */
export function deliveryKey(env: NodeJS.ProcessEnv = process.env): Keypair | null {
  const secret = env.STELLAR_DELIVERY_SECRET?.trim() || env.SESSION_SECRET;
  if (!secret || secret.length < 32) return null;
  return Keypair.fromRawEd25519Seed(Buffer.from(hkdfSync('sha256', secret, '', 'bag-stellar-delivery', 32)));
}

export interface DeliveryDeps {
  signer: Signer;
  find: typeof findArrival;
  outcome: typeof outcomeOf;
  waiting: typeof waitingFor;
  client: Pick<typeof bagClient, 'callOpen' | 'executeOrder' | 'refundOrder'>;
  /** Opens the account on the test network when it is missing. */
  fund(address: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Asked before every transaction this account pays for. False: the budget is used up, so nothing is sent. */
  mayPay(): Promise<boolean>;
}
const depsFor = (key: Keypair, mayPay: DeliveryDeps['mayPay']): DeliveryDeps => ({
  mayPay,
  signer: keypairSigner(key), find: findArrival, outcome: outcomeOf, waiting: waitingFor, client: bagClient,
  fund: async (address) => {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
    if (!res.ok) throw new Error(`Friendbot answered ${res.status}.`);
  },
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
});

const bytes = (hex: string) => nativeToScVal(Buffer.from(hex.slice(2), 'hex'), { type: 'bytes' });

/** Null when this server has no secret to make its account from. */
export async function deliverOnStellar(source: PaidOn, hash: string, using: DeliveryDeps | Pick<DeliveryDeps, 'mayPay'>): Promise<Delivery | null> {
  let deps = 'signer' in using ? using : null;
  if (!deps) {
    const key = deliveryKey();
    if (!key) return null;
    deps = depsFor(key, using.mayPay);
  }
  const { signer, find, outcome, waiting, client, fund, sleep, mayPay } = deps;

  // Two purchases at once use the same account, and the second is refused for its number.
  const send = async <T>(job: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      if (!(await mayPay())) throw new Error('The fee budget for this hour is used up.');
      try {
        return await job();
      } catch (error) {
        const missing = error instanceof Error && error.message.includes('Account not found');
        const refused = error instanceof BagError && error.code === 'SUBMIT_FAILED';
        if (i === 3 || !(missing || refused)) throw error;
        if (missing) await fund(signer.address);
        await sleep(2_000 + Math.random() * 3_000);
      }
    }
  };

  const arrived = await find(bagClient, { source, hash });
  if (!arrived) return { state: 'pending' };
  const { order, message, attestation } = arrived;
  if (order.tokenIn !== STELLAR_USDC) throw new BagError('INVALID_INPUT', 'This payment is not a BAG order.');

  if ((await waiting(order)) === BigInt(0)) {
    const over = await outcome(order);
    if (over) return over;
    try {
      await send(() => client.callOpen(CHAINS.testnet.stellar.forwarder, 'mint_and_forward', [bytes(message), bytes(attestation)], signer));
    } catch (error) {
      if (!failedOnChain(error)) throw error;
      // Someone else was first, or it was all done long ago.
      if ((await waiting(order)) === BigInt(0)) return (await outcome(order)) ?? { state: 'bought', hash: null };
    }
  }
  const expired = Date.now() / 1000 >= order.deadline;
  try {
    // After the deadline anyone may send the money to its owner, and nothing else is possible.
    const { hash: done } = await send<{ hash: string }>(() => (expired ? client.refundOrder(order, signer) : client.executeOrder(order, signer)));
    return { state: expired ? 'returned' : 'bought', hash: done };
  } catch (error) {
    if (!failedOnChain(error)) throw error;
    return (await outcome(order)) ?? { state: 'held' };
  }
}
