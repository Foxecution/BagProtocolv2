import 'server-only';
import { Keypair } from '@stellar/stellar-sdk';
import { AutopilotClient, keypairSigner, type RunResult } from '@bagprotocol/stellar';
import { STELLAR } from '@/lib/config/stellar';
import { bagClient } from './client';

export type StellarPass = { skipped: string } | { runs: RunResult[] };

/**
 * One pass of BAG's bot over the automatic plans on Stellar. The plans and their pace live in the contract, so this
 * needs no database, and two passes at once cannot buy twice. Sends only with AUTOMATION_SEND=true.
 */
export async function runStellarAutopilot(deadlineMs: number, env: NodeJS.ProcessEnv = process.env): Promise<StellarPass> {
  const secret = env.AUTOMATION_STELLAR_KEEPER_SECRET?.trim();
  if (!secret) return { skipped: 'no Stellar bot key' };
  if (env.AUTOMATION_SEND !== 'true') return { skipped: 'sending is off' };
  let bot: Keypair;
  try {
    bot = Keypair.fromSecret(secret);
  } catch {
    return { skipped: 'AUTOMATION_STELLAR_KEEPER_SECRET is not a Stellar secret key' }; // never echo the value
  }
  // Every plan names the bot that may run it, so another key could run none.
  if (bot.publicKey() !== STELLAR.autopilot.keeper) return { skipped: 'the Stellar bot key is not the one plans are signed for' };
  const client = new AutopilotClient(bagClient, STELLAR.autopilot.address);
  return { runs: await client.runDue(keypairSigner(bot), () => Date.now() >= deadlineMs) };
}
