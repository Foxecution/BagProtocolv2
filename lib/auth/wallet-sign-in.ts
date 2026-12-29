import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyMessage } from 'viem';
import { STARTING_DEMO_BALANCE } from '@/lib/config/market';
import { contractWalletSigned } from './contract-wallet';
import { consumeNonce, type SignInPurpose } from './nonce';

// Wallet -> Sign -> Nonce -> User: shared by the web sign-in (app/api/auth/verify) and the partner API.

export interface WalletUser {
  id: string;
  walletAddress: string;
  displayName: string | null;
}
export type WalletSignInResult = { ok: true; user: WalletUser } | { ok: false; reason: 'NONCE' | 'SIGNATURE' };

/** Checks a signed nonce (one-time use) and returns the wallet's user, creating it on first sign-in. Throws on a storage error. */
export async function signInWallet(
  admin: SupabaseClient,
  input: { walletAddress: string; nonce: string; signature: string },
  purpose: SignInPurpose = 'web'
): Promise<WalletSignInResult> {
  // Returns the exact message that was signed, or null if it is missing, mismatched or expired.
  const message = await consumeNonce(input.walletAddress, input.nonce, purpose);
  if (!message) return { ok: false, reason: 'NONCE' };

  const [address, signature] = [input.walletAddress as `0x${string}`, input.signature as `0x${string}`];
  const valid =
    (await verifyMessage({ address, message, signature }).catch(() => false)) ||
    (await contractWalletSigned(address, message, signature).catch((e) => {
      console.error('[sign-in] contract wallet check:', e instanceof Error ? e.message.split('\n')[0] : e);
      throw new Error('Your wallet could not be checked on the network just now. Try again.');
    }));
  if (!valid) return { ok: false, reason: 'SIGNATURE' };

  // Production-hardening P1-9 — atomic get-or-create (supabase/migrations/
  // 0032_add_get_or_create_wallet_user_rpc.sql): two concurrent first logins
  // of one wallet both get the same row instead of a unique-violation error.
  const { data, error } = await admin.rpc('get_or_create_wallet_user', {
    p_wallet_address: input.walletAddress.toLowerCase(),
    p_starting_cash_balance: STARTING_DEMO_BALANCE,
  });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as { id: string; wallet_address: string; display_name: string | null } | undefined;
  if (!row) throw new Error('Could not create or find a user for this wallet.');
  return { ok: true, user: { id: row.id, walletAddress: row.wallet_address, displayName: row.display_name } };
}
