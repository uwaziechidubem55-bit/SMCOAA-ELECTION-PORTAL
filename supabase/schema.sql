-- SMCOAA Election Portal: server-only audit and presence tables.
-- Run this in Supabase Dashboard > SQL Editor > New query.
-- Browser roles (anon/authenticated) are deliberately denied access.

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor text not null default 'system',
  action text not null,
  details jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);

create index if not exists audit_logs_at_desc_idx
  on public.audit_logs (at desc);
create index if not exists audit_logs_action_at_desc_idx
  on public.audit_logs (action, at desc);
create index if not exists audit_logs_actor_idx
  on public.audit_logs (actor);

create table if not exists public.presence (
  anon_id text primary key,
  page text not null default '/',
  role text not null default 'visitor',
  member_id text not null default '',
  last_seen timestamptz not null default now(),
  first_seen timestamptz not null default now(),
  constraint presence_anon_id_length check (char_length(anon_id) between 1 and 40),
  constraint presence_page_length check (char_length(page) <= 60),
  constraint presence_role_allowed check (role in ('admin', 'staff', 'voter', 'visitor')),
  constraint presence_member_id_length check (char_length(member_id) <= 20)
);

create index if not exists presence_last_seen_idx
  on public.presence (last_seen desc);
create index if not exists presence_role_last_seen_idx
  on public.presence (role, last_seen desc);

alter table public.audit_logs enable row level security;
alter table public.presence enable row level security;

-- No browser/API-public access. The server-only Supabase secret key is used
-- only by authenticated Vercel API routes and must never be sent to the client.
revoke all on table public.audit_logs from anon, authenticated;
revoke all on table public.presence from anon, authenticated;
grant all on table public.audit_logs to service_role;
grant all on table public.presence to service_role;
