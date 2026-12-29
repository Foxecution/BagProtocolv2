-- 0061_aave_flows.sql
--
-- Deposits of a Bag's assets into Aave and withdrawals from it (lib/server/aave-zap.ts). One row per Supply or
-- Withdraw event of the pinned Aave pool that the server read from a confirmed receipt of the user's own wallet.
-- Yield is derived from these rows and the chain, never stored. Tokens in Aave stay the user's (they hold the
-- aTokens), so nothing here touches the ledger or tracked holdings.
--
-- Additive, insert-only, safe to run more than once. The Aave card stays hidden until this table exists.

create table if not exists aave_flows (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  bag_id uuid not null references bags(id) on delete cascade,
  chain text not null check (chain in ('base', 'arbitrum')),
  asset text not null check (asset ~ '^0x[0-9a-f]{40}$'),
  kind text not null check (kind in ('SUPPLY', 'WITHDRAW')),
  amount_raw text not null check (amount_raw ~ '^[1-9][0-9]*$'),
  -- The pool's liquidity index at this event, in ray (1e27).
  liquidity_index text not null check (liquidity_index ~ '^[1-9][0-9]*$'),
  tx_hash text not null check (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer not null check (log_index >= 0),
  block_number bigint not null,
  created_at timestamptz not null default now(),
  unique (chain, tx_hash, log_index)
);

create index if not exists aave_flows_user_idx on aave_flows (user_id, chain, asset);

alter table aave_flows enable row level security;
revoke all on table aave_flows from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on table aave_flows from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on table aave_flows from authenticated; end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on table aave_flows from service_role;
    grant select, insert on table aave_flows to service_role;
  end if;
end $$;

notify pgrst, 'reload schema';
