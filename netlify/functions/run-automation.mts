// Netlify Scheduled Function: one automation pass every 15 minutes (/api/cron/run-automation): automatic purchases
// that are due, rebalances worth their cost. Same pattern as the other cron functions. While automation is not
// configured it returns before calling the route, so an unconfigured site spends next to nothing on it.
//
// If this stops running, nothing is bought and nothing moves: the money stays in the owners' wallets.

export default async function handler(): Promise<Response> {
  const missing = ['AUTOMATION_KEEPER_ADDRESS', 'AUTOMATION_DATABASE_URL'].filter((k) => !process.env[k]);
  if (missing.length > 0) return new Response(`skipped: ${missing.join(', ')} not set`, { status: 200 });

  const base = process.env.URL;
  const secret = process.env.CRON_SECRET;
  if (!base || !secret) {
    console.error('[cron:run-automation] URL or CRON_SECRET is not set — skipping.');
    return new Response('not configured', { status: 503 });
  }

  const res = await fetch(`${base}/api/cron/run-automation`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
  const body = await res.text();
  if (!res.ok) console.error(`[cron:run-automation] ${res.status}: ${body.slice(0, 500)}`);
  return new Response(body, { status: res.status });
}

export const config = { schedule: '*/15 * * * *' };
