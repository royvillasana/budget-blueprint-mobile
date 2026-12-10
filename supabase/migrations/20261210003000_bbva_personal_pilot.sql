-- Isolated pilot: no access from the browser, legacy banking, or AI context.
create table public.bbva_pilot_pending (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  state uuid not null unique,
  created_at timestamptz not null default now()
);
create table public.bbva_pilot_connection (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  account_hash text not null,
  provider_session uuid not null,
  account_uid uuid not null,
  expires_at timestamptz not null,
  last_success_at timestamptz,
  imported_through date,
  paused boolean not null default false,
  continuation_key text,
  date_from date,
  date_to date
);
create table public.bbva_pilot_attempts (
  owner_id uuid not null references auth.users(id) on delete cascade,
  started_at timestamptz not null default now(),
  source text not null check(source in ('open', 'background')),
  primary key (owner_id, started_at)
);
create table public.bbva_pilot_activity (
  owner_id uuid not null references auth.users(id) on delete cascade,
  reference_key text not null,
  booked_on date not null,
  signed_cents bigint not null,
  description text not null check(length(description) <= 200),
  currency text not null check(currency = 'EUR'),
  primary key(owner_id, reference_key)
);
create index bbva_pilot_activity_day on public.bbva_pilot_activity(owner_id, booked_on desc);

alter table public.bbva_pilot_pending enable row level security;
alter table public.bbva_pilot_connection enable row level security;
alter table public.bbva_pilot_attempts enable row level security;
alter table public.bbva_pilot_activity enable row level security;
revoke all on public.bbva_pilot_pending, public.bbva_pilot_connection, public.bbva_pilot_attempts, public.bbva_pilot_activity from public, anon, authenticated;
grant select,insert,update,delete on public.bbva_pilot_pending, public.bbva_pilot_connection, public.bbva_pilot_attempts, public.bbva_pilot_activity to service_role;

-- Reserve a request BEFORE network I/O; concurrency cannot consume quota twice.
-- All reads are conservatively counted as background (no spoofed presence headers).
create function public.bbva_pilot_reserve(p_owner uuid, p_source text)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  c public.bbva_pilot_connection%rowtype;
  v_now timestamptz := clock_timestamp();
  v_all int;
  v_background int;
  v_delay interval;
begin
  if p_source not in ('open','background') then raise exception 'invalid source'; end if;
  select * into c from public.bbva_pilot_connection where owner_id = p_owner for update;
  if not found then return 'not_connected'; end if;
  if c.paused or c.expires_at <= v_now then return 'needs_consent'; end if;
  delete from public.bbva_pilot_attempts where owner_id = p_owner and started_at <= v_now - interval '24 hours';
  select count(*), count(*) filter(where source = 'background') into v_all,v_background
    from public.bbva_pilot_attempts where owner_id = p_owner;
  if v_all >= 4 or (p_source = 'background' and v_background >= 2) then return 'limit'; end if;
  v_delay := case when p_source = 'background' then interval '4 hours' else interval '5 minutes' end;
  if exists (select 1 from public.bbva_pilot_attempts where owner_id = p_owner and started_at > v_now - v_delay)
  then return 'recent'; end if;
  insert into public.bbva_pilot_attempts(owner_id, source, started_at) values(p_owner,p_source,v_now);
  return 'allowed';
end; $$;
revoke execute on function public.bbva_pilot_reserve(uuid,text) from public, anon, authenticated;
grant execute on function public.bbva_pilot_reserve(uuid,text) to service_role;

-- Commit each fetched page atomically, accepting the response only if its session
-- is still current. Provider continuation state and already stored rows survive retries.
create function public.bbva_pilot_store_page(p_owner uuid, p_session uuid, p_rows jsonb, p_next text, p_from date, p_to date)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare c public.bbva_pilot_connection%rowtype;
begin
  select * into c from public.bbva_pilot_connection where owner_id = p_owner for update;
  if not found or c.provider_session <> p_session or c.paused or c.expires_at <= now() then return false; end if;
  insert into public.bbva_pilot_activity(owner_id, reference_key, booked_on, signed_cents, description, currency)
    select p_owner, r.key, r."bookedOn", r."signedCents", r.description, r.currency
    from jsonb_to_recordset(p_rows) as r(key text, "bookedOn" date, "signedCents" bigint, description text, currency text)
    on conflict(owner_id, reference_key) do nothing;
  update public.bbva_pilot_connection set continuation_key = p_next,
    date_from = case when p_next is not null then p_from end,
    date_to = case when p_next is not null then p_to end,
    last_success_at = case when p_next is null then clock_timestamp() else c.last_success_at end,
    imported_through = case when p_next is null then p_to else c.imported_through end
    where owner_id = p_owner;
  return true;
end; $$;
revoke execute on function public.bbva_pilot_store_page(uuid,uuid,jsonb,text,date,date) from public, anon, authenticated;
grant execute on function public.bbva_pilot_store_page(uuid,uuid,jsonb,text,date,date) to service_role;
