import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sql = readFileSync('supabase/cron.sql', 'utf8');
const scheduled = [...sql.matchAll(/^(-- )?select cron\.schedule\('bag-([a-z-]+)',\s*'([^']+)',\s*\$\$select bag_jobs\.call\('([a-z-]+)'\)\$\$\);/gm)];

describe('scheduled jobs (supabase/cron.sql)', () => {
  it('names every /api/cron route, and no route that does not exist', () => {
    expect(scheduled.map((m) => m[4]).sort()).toEqual(readdirSync('app/api/cron').sort());
    for (const m of scheduled) expect(m[2]).toBe(m[4]);
  });

  it('leaves the creator reward jobs off until a vault is configured', () => {
    expect(scheduled.filter((m) => m[1]).map((m) => m[4]).sort()).toEqual(['reconcile-creator-rewards', 'settle-creator-rewards']);
  });

  it('keeps crons out of vercel.json: the free plan refuses a deployment with one that runs more than daily', () => {
    expect(JSON.parse(readFileSync('vercel.json', 'utf8'))).not.toHaveProperty('crons');
  });
});
