import type { Pool } from 'pg';
import type { Hex } from 'viem';
import type { SignedYieldAuthorization, YieldAuthorizationStore } from './keeper-hook';
import type { YieldAuthorization } from './terms';

// Yield authorizations next to the DCA keeper's jobs, in the keeper's OWN database (never the
// app's Supabase). Its own schema, so `drop schema idle_yield cascade` removes the feature.

export const IDLE_YIELD_SCHEMA_SQL = `
create schema if not exists idle_yield;
create table if not exists idle_yield.authorizations (
  dca_authorization_id text primary key check (dca_authorization_id ~ '^0x[0-9a-f]{64}$'),
  doc jsonb not null,
  updated_at timestamptz not null default now()
);
`;

const BIGINT_FIELDS = ['maxBalanceAfter', 'maxTotalAssets', 'minAssetsPerShare', 'validAfter', 'expiresAt', 'nonce'] as const;

export class PostgresYieldStore implements YieldAuthorizationStore {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async migrate(): Promise<void> {
    await this.pool.query(IDLE_YIELD_SCHEMA_SQL);
  }

  /** Attaches (or replaces) the yield authorization of a DCA plan. The contract checks the signature on every use. */
  async put(dcaAuthorizationId: Hex, entry: SignedYieldAuthorization): Promise<void> {
    const a = entry.authorization;
    const doc = { signature: entry.signature, authorization: { ...a, ...Object.fromEntries(BIGINT_FIELDS.map((k) => [k, a[k].toString()])) } };
    await this.pool.query(
      `insert into idle_yield.authorizations (dca_authorization_id, doc) values ($1, $2)
       on conflict (dca_authorization_id) do update set doc = excluded.doc, updated_at = now()`,
      [dcaAuthorizationId.toLowerCase(), JSON.stringify(doc)]
    );
  }

  async remove(dcaAuthorizationId: Hex): Promise<void> {
    await this.pool.query('delete from idle_yield.authorizations where dca_authorization_id = $1', [dcaAuthorizationId.toLowerCase()]);
  }

  async find(dcaAuthorizationId: Hex): Promise<SignedYieldAuthorization | null> {
    const { rows } = await this.pool.query('select doc from idle_yield.authorizations where dca_authorization_id = $1', [dcaAuthorizationId.toLowerCase()]);
    const doc = rows[0]?.doc;
    if (!doc) return null;
    const authorization = { ...doc.authorization, ...Object.fromEntries(BIGINT_FIELDS.map((k) => [k, BigInt(doc.authorization[k])])) } as YieldAuthorization;
    return { authorization, signature: doc.signature };
  }
}
