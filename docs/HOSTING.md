# Hosting the testnet site

The site runs on Vercel's free Hobby plan and a free Supabase project. The Hobby plan is for
[non-commercial, personal use](https://vercel.com/docs/plans/hobby): a site that earns money needs the paid
plan or another host.

## Set up

1. **Database.** Create a new Supabase project. Do not reuse the old one: it holds main network records under the
   same chain names. In the SQL editor run `supabase/schema.sql`, then add the test assets with
   `npx tsx scripts/seed-input-assets.ts`.
2. **Site.** In Vercel, import this repository and paste the environment variables below before the first deploy.
   `main` is published on every push; `claude/` branches are not built (`vercel.json`).
3. **Scheduled jobs.** Put the site's address and `CRON_SECRET` at the top of `supabase/cron.sql` and run it in the
   SQL editor. The free Vercel plan starts a job at most once a day, so the database calls the site instead.

## Environment variables

| Name | Value |
|---|---|
| `SUPABASE_URL_TESTNET`, `SUPABASE_SERVICE_ROLE_KEY_TESTNET` | from the Supabase project's API settings |
| `SESSION_SECRET`, `CRON_SECRET` | two different long random strings |
| `STELLAR_DELIVERY_SECRET` | optional, a third random string: keeps the Stellar delivery account when `SESSION_SECRET` changes |
| `NEXT_PUBLIC_IDLE_YIELD` | `true` |
| `REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY` | signs creator fees on sales, on all three EVM networks |
| `AUTOMATION_*` | automatic buying and rebalancing, see [AUTOMATION.md](AUTOMATION.md) |
| `APP_ORIGIN` | only with a domain of your own; otherwise the request's address is used |

Contract addresses are in `lib/config/deployments.ts` and need no variable.

## Scheduled jobs

| Job | When | Does |
|---|---|---|
| `run-automation` | every 15 minutes | automatic buying and rebalancing |
| `settle-pending-executions` | hourly | books trades whose browser closed before confirmation |
| `reconcile-wallets` | hourly | compares recorded positions with the chain |
| `refresh-asset-routes` | hourly | checks which assets can be traded |
| `snapshot-bag-navs` | hourly | records basket values for charts |
| `settle-creator-rewards`, `reconcile-creator-rewards` | off | need a creator rewards vault |

To see the last runs, in the SQL editor:

```sql
select created, status_code, left(content, 200) from net._http_response order by created desc limit 10;
```

A free Supabase project can be [paused after a week without activity](https://supabase.com/docs/guides/platform/free-project-pausing).
The scheduled jobs use it every hour, which should keep it awake. If it does pause, restore it from the Supabase dashboard.
