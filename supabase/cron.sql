-- Scheduled jobs of the testnet site. Run once in the Supabase SQL editor, after schema.sql and after
-- the site is online. Running it again is safe: it replaces the address, the secret and the schedules.
--
-- The database calls the site's /api/cron routes, because the free Vercel plan starts a job at most once
-- a day. Change the two values below first. The secret must equal CRON_SECRET on the site.
do $$
declare
  site   text := 'https://YOUR-SITE.vercel.app';
  secret text := 'YOUR-CRON-SECRET';
  existing uuid;
begin
  if site like '%YOUR-SITE%' or secret like 'YOUR-%' then
    raise exception 'Set the site address and the cron secret at the top of this file first.';
  end if;

  create extension if not exists pg_cron;
  create extension if not exists pg_net with schema extensions;

  select id into existing from vault.secrets where name = 'bag_site_url';
  if existing is null then perform vault.create_secret(rtrim(site, '/'), 'bag_site_url');
  else perform vault.update_secret(existing, rtrim(site, '/')); end if;

  select id into existing from vault.secrets where name = 'bag_cron_secret';
  if existing is null then perform vault.create_secret(secret, 'bag_cron_secret');
  else perform vault.update_secret(existing, secret); end if;
end $$;

create schema if not exists bag_jobs;
revoke all on schema bag_jobs from public;

create or replace function bag_jobs.call(job text) returns bigint
language sql
set search_path = ''
as $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'bag_site_url') || '/api/cron/' || job,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'bag_cron_secret')
    ),
    timeout_milliseconds := 60000
  );
$$;
revoke all on function bag_jobs.call(text) from public;

-- Minutes are spread out so the jobs do not start together.
select cron.schedule('bag-run-automation',            '*/15 * * * *', $$select bag_jobs.call('run-automation')$$);
select cron.schedule('bag-settle-pending-executions', '5 * * * *',    $$select bag_jobs.call('settle-pending-executions')$$);
select cron.schedule('bag-reconcile-wallets',         '20 * * * *',   $$select bag_jobs.call('reconcile-wallets')$$);
select cron.schedule('bag-refresh-asset-routes',      '35 * * * *',   $$select bag_jobs.call('refresh-asset-routes')$$);
select cron.schedule('bag-snapshot-bag-navs',         '50 * * * *',   $$select bag_jobs.call('snapshot-bag-navs')$$);

-- Only with a creator rewards vault configured on the site (CREATOR_REWARDS_VAULT_ADDRESS_TESTNET); without
-- one these routes refuse every call. Remove the dashes to switch them on.
-- select cron.schedule('bag-settle-creator-rewards',    '10,25,40,55 * * * *', $$select bag_jobs.call('settle-creator-rewards')$$);
-- select cron.schedule('bag-reconcile-creator-rewards', '12 * * * *',          $$select bag_jobs.call('reconcile-creator-rewards')$$);

-- To check afterwards:
--   select jobname, schedule, active from cron.job;
--   select created, status_code, left(content, 200) from net._http_response order by created desc limit 10;
