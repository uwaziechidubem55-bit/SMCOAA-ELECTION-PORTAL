-- Supplemental SQL for moving presence heartbeat throttling off Firestore.
-- Run in Supabase Dashboard > SQL Editor > New query.

create table if not exists public.presence_rate_limits (
  bucket_key text primary key,
  window_start timestamptz not null,
  hit_count integer not null check (hit_count >= 0),
  expires_at timestamptz not null
);

create index if not exists presence_rate_limits_expiry_idx
  on public.presence_rate_limits (expires_at);

alter table public.presence_rate_limits enable row level security;
revoke all on table public.presence_rate_limits from anon, authenticated;
grant all on table public.presence_rate_limits to service_role;

create or replace function public.consume_presence_rate_limit(
  p_bucket_key text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_start timestamptz;
  v_count integer;
  v_expiry timestamptz;
begin
  if p_limit < 1 or p_window_seconds < 1 or length(p_bucket_key) > 180 then
    raise exception 'invalid rate limit parameters';
  end if;

  insert into public.presence_rate_limits as current_bucket
    (bucket_key, window_start, hit_count, expires_at)
  values
    (p_bucket_key, v_now, 1, v_now + make_interval(secs => p_window_seconds))
  on conflict (bucket_key) do update set
    window_start = case
      when current_bucket.window_start + make_interval(secs => p_window_seconds) <= v_now then v_now
      else current_bucket.window_start
    end,
    hit_count = case
      when current_bucket.window_start + make_interval(secs => p_window_seconds) <= v_now then 1
      else current_bucket.hit_count + 1
    end,
    expires_at = case
      when current_bucket.window_start + make_interval(secs => p_window_seconds) <= v_now then v_now + make_interval(secs => p_window_seconds)
      else current_bucket.expires_at
    end
  returning current_bucket.window_start, current_bucket.hit_count, current_bucket.expires_at
    into v_start, v_count, v_expiry;

  if v_count > p_limit then
    return query select false, greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - v_now)))::integer);
  else
    return query select true, 0;
  end if;
end;
$$;

revoke all on function public.consume_presence_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_presence_rate_limit(text, integer, integer) to service_role;
