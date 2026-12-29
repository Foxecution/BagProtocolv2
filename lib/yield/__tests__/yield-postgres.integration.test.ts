import { afterAll, beforeAll, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import type { Hex } from 'viem';
import { endPoolCompletely } from '@/lib/server/__tests__/integration/pg-close';
import { PostgresYieldStore } from '../postgres-store';

// INTEGRATION: a real PostgreSQL (TEST_DATABASE_URL); a scratch database is created and dropped.
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is not set. Integration tests need a real PostgreSQL; they never skip silently.');
const dbName = `idle_yield_${crypto.randomBytes(4).toString('hex')}`;
let admin: Pool;
let pool: Pool;

beforeAll(async () => {
  admin = new Pool({ connectionString: url });
  await admin.query(`create database ${dbName}`);
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  pool = new Pool({ connectionString: u.toString() });
});
afterAll(async () => {
  if (pool) await endPoolCompletely(pool);
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await endPoolCompletely(admin);
});

it('stores one authorization per DCA plan, exactly, and replaces it', async () => {
  const store = new PostgresYieldStore(pool);
  await store.migrate();
  await store.migrate(); // idempotent
  const id = `0x${'AB'.repeat(32)}` as Hex;
  const addr = '0x1111111111111111111111111111111111111111' as Hex;
  const b = BigInt;
  const entry = {
    signature: '0x1234' as Hex,
    authorization: { owner: addr, vault: addr, asset: addr, allowedCaller: addr, maxBalanceAfter: b(1), maxTotalAssets: (b(1) << b(255)) + b(7), minAssetsPerShare: b(3), validAfter: b(0), expiresAt: b(5), nonce: b(6) },
  };
  expect(await store.find(id)).toBeNull();
  await store.put(id, entry);
  expect(await store.find(id)).toEqual(entry);
  await store.put(id, { ...entry, signature: '0x99' });
  expect((await store.find(id.toLowerCase() as Hex))!.signature).toBe('0x99');
});
