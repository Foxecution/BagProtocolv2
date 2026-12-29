import { createWalletClient, isAddressEqual, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { idleYieldEnabled, yieldVaultFor, type YieldVault } from '@/lib/config/yield-vaults';
import { getChainTransport } from '@/lib/blockchain/rpc/clients';
import { AutomationRefusal } from '@/lib/automation/build';
import type { AutomationChain } from '@/lib/automation/chain';
import type { Deps, Session } from '@/lib/automation/service';
import type { AutomationStore, DcaPlan } from '@/lib/automation/store';
import type { BeforeRun } from '@/lib/dca/keeper/keeper';
import { createYieldBeforeRun, type TopUpClients } from './keeper-hook';
import { PostgresYieldStore } from './postgres-store';
import { yieldTypedData, type YieldAuthorization } from './terms';

// Joins idle yield to BAG's automatic buying (lib/automation). Off until the vault panel is on
// (NEXT_PUBLIC_IDLE_YIELD) and the contract and its caller are configured. docs/IDLE_YIELD.md.

export interface YieldConfig {
  vault: YieldVault;
  topUp: Hex;
  /** keccak256 of the reviewed BagYieldTopUp's runtime code on this chain. */
  codeHash: Hex;
  /** The gas-only account that calls it. Not the DCA bot's: that account's nonces are allocated by its keeper. */
  caller: Hex;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export function yieldConfig(chain: BagChain, stable: string, env: Record<string, string | undefined> = process.env): YieldConfig | null {
  const key = chain.toUpperCase();
  const topUp = env[`YIELD_TOP_UP_ADDRESS_${key}`]?.trim() ?? '';
  const codeHash = env[`YIELD_TOP_UP_CODE_HASH_${key}`]?.trim() ?? '';
  const caller = env.YIELD_CALLER_ADDRESS?.trim() ?? '';
  const vault = yieldVaultFor(chain, stable);
  if (!idleYieldEnabled() || !vault || !ADDRESS_RE.test(topUp) || !HASH_RE.test(codeHash) || !ADDRESS_RE.test(caller)) return null;
  return { vault, topUp: topUp.toLowerCase() as Hex, codeHash: codeHash.toLowerCase() as Hex, caller: caller.toLowerCase() as Hex };
}

const migrated = new WeakMap<object, Promise<void>>();
async function yieldStore(automation: Pick<AutomationStore, 'pool'>): Promise<PostgresYieldStore> {
  const store = new PostgresYieldStore(automation.pool);
  let m = migrated.get(automation.pool);
  if (!m) {
    m = store.migrate().catch((e) => {
      migrated.delete(automation.pool);
      throw e;
    });
    migrated.set(automation.pool, m);
  }
  await m;
  return store;
}

async function assertReviewed(chain: AutomationChain, y: YieldConfig) {
  const code = await chain.publicClient.getCode({ address: y.topUp });
  if (keccak256(code ?? '0x') !== y.codeHash) throw new Error(`the yield contract at ${y.topUp} is not the reviewed build`);
}

/** The hook of the scheduled pass; undefined when yield is off here or the bot is not sending. Never throws. */
export async function automationBeforeRun(
  store: Pick<AutomationStore, 'pool'>,
  chain: AutomationChain,
  onProblem: (message: string) => void,
  y = yieldConfig(chain.config.chain, chain.config.stable.address),
  wallet?: TopUpClients['walletClient']
): Promise<((run: BeforeRun) => Promise<void>) | undefined> {
  if (!y || !chain.walletClient) return undefined;
  try {
    if (y.caller === chain.config.keeper) throw new Error('YIELD_CALLER_ADDRESS must not be the automation keeper');
    if (!wallet) {
      const key = process.env.YIELD_CALLER_PRIVATE_KEY?.trim() ?? '';
      if (!HASH_RE.test(key)) throw new Error('YIELD_CALLER_PRIVATE_KEY is not a private key');
      const account = privateKeyToAccount(key as Hex);
      if (!isAddressEqual(account.address, y.caller)) throw new Error('YIELD_CALLER_PRIVATE_KEY is not the key of YIELD_CALLER_ADDRESS');
      wallet = createWalletClient({ account, chain: BAG_CHAINS[chain.config.chain].viemChain, transport: getChainTransport(chain.config.chain) }) as unknown as TopUpClients['walletClient'];
    }
    await assertReviewed(chain, y);
    return createYieldBeforeRun({
      topUp: y.topUp,
      store: await yieldStore(store),
      clients: { publicClient: chain.publicClient as unknown as TopUpClients['publicClient'], walletClient: wallet },
      // A pass has seconds, not minutes. A top-up mined later is found by the next pass.
      receiptTimeoutMs: 8_000,
      onOutcome: (run, o) => {
        if (o.result === 'FAILED' || o.result === 'MISMATCH') onProblem(`yield ${run.authorizationId.slice(0, 10)} ${o.result}: ${o.detail ?? ''}`);
      },
    });
  } catch (e) {
    onProblem(`yield: ${(e as Error).message.split('\n')[0].replace(/https?:\/\/\S+/g, '<url>')}`);
    return undefined;
  }
}

async function ownDcaPlan(d: Pick<Deps, 'store'>, s: Session, bagId: string, planId: string): Promise<DcaPlan> {
  const plan = HASH_RE.test(planId) ? await d.store.get(planId) : null;
  if (!plan || plan.userId !== s.userId || plan.bagId !== bagId.toLowerCase() || plan.kind !== 'DCA') throw new AutomationRefusal('Plan not found.', 404);
  return plan;
}

export interface PlanYieldView {
  /** Null: this deployment offers no yield for the plan. */
  offer: { vaultAddress: Hex; topUp: Hex; caller: Hex; schedule: { amountPerRun: bigint; totalBudget: bigint; expiresAt: bigint } } | null;
  attached: boolean;
}

export async function planYield(d: Deps, s: Session, bagId: string, planId: string, y = yieldConfig(d.chain.config.chain, d.chain.config.stable.address)): Promise<PlanYieldView> {
  const plan = await ownDcaPlan(d, s, bagId, planId);
  if (!y || !plan.active || !isAddressEqual(plan.authorization.inputToken, y.vault.asset.address)) return { offer: null, attached: false };
  await assertReviewed(d.chain, y); // the owner is about to approve vault shares to it
  const { amountPerRun, totalBudget, expiresAt } = plan.authorization.schedule;
  return { offer: { vaultAddress: y.vault.address, topUp: y.topUp, caller: y.caller, schedule: { amountPerRun, totalBudget, expiresAt } }, attached: (await (await yieldStore(d.store)).find(plan.id)) !== null };
}

/** Stores the owner's signed limits, only when they are this plan's own. */
export async function attachPlanYield(d: Deps, s: Session, bagId: string, planId: string, body: unknown, y = yieldConfig(d.chain.config.chain, d.chain.config.stable.address)): Promise<{ attached: true }> {
  const plan = await ownDcaPlan(d, s, bagId, planId);
  if (!y) throw new AutomationRefusal('Yield is not available here.', 404);
  if (!plan.active) throw new AutomationRefusal('This plan has ended.');
  const { authorization: a, signature } = (body ?? {}) as { authorization?: YieldAuthorization; signature?: Hex };
  const p = plan.authorization;
  const same = (x: unknown, z: string) => typeof x === 'string' && x.toLowerCase() === z.toLowerCase();
  const matches =
    a && same(a.owner, p.owner) && same(a.vault, y.vault.address) && same(a.asset, p.inputToken) && same(a.allowedCaller, y.caller) &&
    a.maxBalanceAfter === p.schedule.amountPerRun && a.maxTotalAssets === p.schedule.totalBudget && a.expiresAt === p.schedule.expiresAt &&
    a.validAfter === BigInt(0) && typeof a.minAssetsPerShare === 'bigint' && a.minAssetsPerShare > BigInt(0) && typeof a.nonce === 'bigint' && a.nonce >= BigInt(0);
  if (!matches) throw new AutomationRefusal('These limits are not the ones of this plan. Start again.', 400);
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130,8192}$/.test(signature)) throw new AutomationRefusal('The signature is missing.', 400);
  // Only the known fields are kept.
  const authorization: YieldAuthorization = {
    owner: a.owner, vault: a.vault, asset: a.asset, allowedCaller: a.allowedCaller, maxBalanceAfter: a.maxBalanceAfter, maxTotalAssets: a.maxTotalAssets,
    minAssetsPerShare: a.minAssetsPerShare, validAfter: a.validAfter, expiresAt: a.expiresAt, nonce: a.nonce,
  };
  const ok = await d.chain.publicClient.verifyTypedData({ address: p.owner, ...yieldTypedData(authorization, { chainId: plan.chainId, topUp: y.topUp }), signature } as never).catch(() => false);
  if (!ok) throw new AutomationRefusal('The signature does not match these limits.', 400);
  await (await yieldStore(d.store)).put(plan.id, { authorization, signature });
  return { attached: true };
}

/** BAG stops using the vault for this plan at once. The money stays where it is. */
export async function detachPlanYield(d: Pick<Deps, 'store'>, s: Session, bagId: string, planId: string): Promise<{ attached: false }> {
  const plan = await ownDcaPlan(d, s, bagId, planId);
  await (await yieldStore(d.store)).remove(plan.id);
  return { attached: false };
}
