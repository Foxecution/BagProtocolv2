import { Keypair } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const bot = Keypair.random();
vi.mock('@/lib/config/stellar', async (original) => {
  const real = await original<typeof import('@/lib/config/stellar')>();
  return { ...real, STELLAR: { ...real.STELLAR, autopilot: { ...real.STELLAR.autopilot, get keeper() { return bot.publicKey(); } } } };
});
import { AutopilotClient } from '@bagprotocol/stellar';
import { runStellarAutopilot } from '../autopilot';

const runDue = vi.spyOn(AutopilotClient.prototype, 'runDue');
const pass = (env: Record<string, string>) => runStellarAutopilot(Date.now() + 1_000, env as unknown as NodeJS.ProcessEnv);

describe('the Stellar part of the automation job', () => {
  beforeEach(() => runDue.mockReset().mockResolvedValue([{ id: 0, status: 'done', hash: 'ab' }]));

  it('does nothing without its key, with sending off, or with a key no plan names', async () => {
    const secret = bot.secret();
    expect(await pass({ AUTOMATION_SEND: 'true' })).toHaveProperty('skipped');
    expect(await pass({ AUTOMATION_STELLAR_KEEPER_SECRET: secret })).toHaveProperty('skipped');
    expect(await pass({ AUTOMATION_SEND: 'true', AUTOMATION_STELLAR_KEEPER_SECRET: Keypair.random().secret() })).toHaveProperty('skipped');
    const typo = await pass({ AUTOMATION_SEND: 'true', AUTOMATION_STELLAR_KEEPER_SECRET: `${secret}x` });
    expect(JSON.stringify(typo)).not.toContain(secret);
    expect(runDue).not.toHaveBeenCalled();
  });

  it('runs the due plans as the bot, and stops at the deadline', async () => {
    expect(await pass({ AUTOMATION_SEND: 'true', AUTOMATION_STELLAR_KEEPER_SECRET: bot.secret() })).toEqual({ runs: [{ id: 0, status: 'done', hash: 'ab' }] });
    const [signer, stop] = runDue.mock.calls[0]!;
    expect(signer.address).toBe(bot.publicKey());
    expect(stop!()).toBe(false);
    vi.useFakeTimers({ now: Date.now() + 5_000 });
    expect(stop!()).toBe(true);
    vi.useRealTimers();
  });
});
