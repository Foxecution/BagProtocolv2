import type { Pool } from 'pg';
import type { Hex } from 'viem';
import type { DcaAuthorization } from '@/packages/bag-sdk/src/dca';
import type { RebalanceAuthorization } from '@/packages/bag-sdk/src/rebalance';
import { fromBigJson, toBigJson } from './json';

// -----------------------------------------------------------------------------
// The signed plans BAG's bot acts on, and who they belong to. Its own schema
// (`bag_automation`), in the same database as the DCA keeper's (`dca_keeper`),
// never exposed through PostgREST. A plan row holds a signature that only
// allows what the owner signed: it moves nothing to anyone else.
// -----------------------------------------------------------------------------

export type PlanKind = 'DCA' | 'REBALANCE';

interface PlanBase {
  /** The authorization id (EIP-712 digest), lowercase. */
  id: Hex;
  chain: string;
  chainId: number;
  executor: Hex;
  userId: string;
  bagId: string;
  signature: Hex;
  fromBlock: bigint;
  state: string;
  detail: string | null;
  /** The owner told BAG to stop. Final. */
  stoppedAt: string | null;
  active: boolean;
  createdAt: string;
  /** Rebalance transactions sent under this plan (by the bot, or reported by the owner). */
  sent: Hex[];
  /** Transactions already booked in the position. */
  booked: Hex[];
}
export type DcaPlan = PlanBase & { kind: 'DCA'; authorization: DcaAuthorization };
export type RebalancePlanRow = PlanBase & { kind: 'REBALANCE'; authorization: RebalanceAuthorization };
export type Plan = DcaPlan | RebalancePlanRow;

export const AUTOMATION_SCHEMA_SQL = `
create schema if not exists bag_automation;
create table if not exists bag_automation.plans (
  id text primary key check (id ~ '^0x[0-9a-f]{64}$'),
  kind text not null check (kind in ('DCA', 'REBALANCE')),
  chain text not null,
  chain_id integer not null,
  executor text not null,
  user_id uuid not null,
  bag_id uuid not null,
  authorization_terms jsonb not null,
  signature text not null,
  from_block bigint not null,
  state text not null default 'SCHEDULED',
  detail text,
  active boolean not null default true,
  stopped_at timestamptz,
  next_check_at timestamptz not null default now(),
  sent jsonb not null default '[]'::jsonb,
  booked jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create unique index if not exists plans_one_active_uq on bag_automation.plans (user_id, bag_id, kind) where active;
create index if not exists plans_due_idx on bag_automation.plans (chain, kind, next_check_at) where active;
`;

interface Row {
  id: Hex;
  kind: PlanKind;
  chain: string;
  chain_id: number;
  executor: Hex;
  user_id: string;
  bag_id: string;
  authorization_terms: object;
  signature: Hex;
  from_block: string;
  state: string;
  detail: string | null;
  active: boolean;
  stopped_at: Date | string | null;
  sent: Hex[];
  booked: Hex[];
  created_at: Date | string;
}

const fromRow = (r: Row): Plan =>
  ({
    id: r.id, kind: r.kind, chain: r.chain, chainId: r.chain_id, executor: r.executor, userId: r.user_id, bagId: r.bag_id,
    authorization: fromBigJson(r.authorization_terms), signature: r.signature, fromBlock: BigInt(r.from_block), state: r.state, detail: r.detail,
    active: r.active, stoppedAt: r.stopped_at && new Date(r.stopped_at).toISOString(), sent: r.sent, booked: r.booked, createdAt: new Date(r.created_at).toISOString(),
  }) as Plan;

export class PlanConflictError extends Error {
  constructor() {
    super('There is already an active plan of this kind for this Bag. Stop it first.');
  }
}

/** An arbitrary constant: one automation pass at a time, whatever starts it. */
const PASS_LOCK = 4_663_021;

export class AutomationStore {
  constructor(readonly pool: Pool) {}

  async migrate(): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select pg_advisory_xact_lock(hashtext('bag_automation.migrate'))");
      await c.query(AUTOMATION_SCHEMA_SQL);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      throw e;
    } finally {
      c.release();
    }
  }

  /** Runs `fn` unless another pass holds the lock; then null. A transaction-level lock, so it also works behind a pooler. */
  async exclusive<T>(fn: () => Promise<T>): Promise<T | null> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const { rows } = await c.query('select pg_try_advisory_xact_lock($1) as ok', [PASS_LOCK]);
      return rows[0].ok ? await fn() : null;
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
  }

  /** Idempotent by id. Throws PlanConflictError when the user already has an active plan of this kind for the Bag. */
  async insert(p: Pick<Plan, 'id' | 'kind' | 'chain' | 'chainId' | 'executor' | 'userId' | 'bagId' | 'authorization' | 'signature' | 'fromBlock'>): Promise<Plan> {
    try {
      await this.pool.query(
        `insert into bag_automation.plans (id, kind, chain, chain_id, executor, user_id, bag_id, authorization_terms, signature, from_block)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) on conflict (id) do nothing`,
        [p.id, p.kind, p.chain, p.chainId, p.executor, p.userId, p.bagId, toBigJson(p.authorization), p.signature, p.fromBlock.toString()],
      );
    } catch (e) {
      if ((e as { constraint?: string }).constraint === 'plans_one_active_uq') throw new PlanConflictError();
      throw e;
    }
    return (await this.get(p.id))!;
  }

  async get(id: string): Promise<Plan | null> {
    const { rows } = await this.pool.query<Row>('select * from bag_automation.plans where id = $1', [id.toLowerCase()]);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async forUser(userId: string, bagId?: string): Promise<Plan[]> {
    const { rows } = await this.pool.query<Row>('select * from bag_automation.plans where user_id = $1 and ($2::uuid is null or bag_id = $2) order by created_at desc limit 50', [userId, bagId ?? null]);
    return rows.map(fromRow);
  }

  /** Active plans of a chain, longest waiting first. DCA timing belongs to the keeper; `dueOnly` is for rebalancing. */
  async active(chain: string, kind: PlanKind, o: { dueOnly?: boolean; limit?: number } = {}): Promise<Plan[]> {
    const { rows } = await this.pool.query<Row>(
      'select * from bag_automation.plans where chain = $1 and kind = $2 and active and (not $3 or next_check_at <= now()) order by next_check_at limit $4',
      [chain, kind, o.dueOnly ?? false, o.limit ?? 100],
    );
    return rows.map(fromRow);
  }

  /** Plans that may still have a run to book: active ones, and ones that ended in the last week. */
  async bookable(chain: string, limit = 200): Promise<Plan[]> {
    const { rows } = await this.pool.query<Row>(
      `select * from bag_automation.plans where chain = $1 and (active or next_check_at > now() - interval '7 days') order by created_at limit $2`,
      [chain, limit],
    );
    return rows.map(fromRow);
  }

  async update(id: string, p: { state: string; detail: string | null; active: boolean; waitSeconds?: number }): Promise<void> {
    await this.pool.query(
      `update bag_automation.plans set state = $2, detail = $3, active = $4 and stopped_at is null, next_check_at = now() + ($5::integer * interval '1 second') where id = $1 and stopped_at is null`,
      [id, p.state, p.detail?.slice(0, 500) ?? null, p.active, p.waitSeconds ?? 0],
    );
  }

  /** Stops the bot for this plan at once. True when the plan is this user's. */
  async stop(id: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `update bag_automation.plans set stopped_at = coalesce(stopped_at, now()), state = 'STOPPED', detail = null, active = false, next_check_at = now() where id = $1 and user_id = $2`,
      [id.toLowerCase(), userId],
    );
    return rowCount === 1;
  }

  async isStopped(id: string): Promise<boolean> {
    const { rows } = await this.pool.query('select stopped_at is not null as s from bag_automation.plans where id = $1', [id.toLowerCase()]);
    // A job without a plan row was not added through the app: not ours to run.
    return rows[0]?.s ?? true;
  }

  /** Adds a transaction to the plan's `sent` or `booked` list, once. */
  async addTx(id: string, list: 'sent' | 'booked', hash: Hex): Promise<void> {
    await this.pool.query(`update bag_automation.plans set ${list} = ${list} || to_jsonb($2::text), next_check_at = least(next_check_at, now() + interval '1 minute') where id = $1 and not ${list} ? $2::text`, [id, hash.toLowerCase()]);
  }

  /** Forgets a sent transaction that moved nothing (reverted, or never mined). */
  async dropSent(id: string, hash: Hex): Promise<void> {
    await this.pool.query('update bag_automation.plans set sent = sent - $2::text where id = $1', [id, hash.toLowerCase()]);
  }
}
