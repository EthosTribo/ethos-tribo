-- Stores only the Google Place ID, which is exempt from Google's caching restrictions.
-- The existing community-entered location text remains unchanged.

begin;

alter table public.events
  add column if not exists location_place_id text not null default '';

alter table public.occurrences
  add column if not exists location_place_id text not null default '';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'events_location_place_id_check'
      and conrelid = 'public.events'::regclass
  ) then
    alter table public.events
      add constraint events_location_place_id_check check (char_length(location_place_id) <= 255);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'occurrences_location_place_id_check'
      and conrelid = 'public.occurrences'::regclass
  ) then
    alter table public.occurrences
      add constraint occurrences_location_place_id_check check (char_length(location_place_id) <= 255);
  end if;
end
$$;

create or replace function public.create_due_recurring_occurrences()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event public.events%rowtype;
  v_last public.occurrences%rowtype;
  v_local_date date;
  v_next_date date;
  v_start timestamptz;
  v_end timestamptz;
  v_created integer := 0;
  v_days integer;
begin
  for v_event in
    select e.* from public.events e
    where e.active and e.type = 'recorrente'
    order by e.id
  loop
    select o.* into v_last from public.occurrences o
    where o.event_id = v_event.id
    order by o.starts_at desc limit 1;
    if not found or v_last.ends_at > now()
      or (now() at time zone 'America/Sao_Paulo')::date <=
         (v_last.ends_at at time zone 'America/Sao_Paulo')::date then
      continue;
    end if;

    v_local_date := (v_last.starts_at at time zone 'America/Sao_Paulo')::date;
    v_days := (v_event.weekday - extract(dow from v_local_date)::integer + 7) % 7;
    if v_days = 0 then v_days := 7; end if;
    v_next_date := v_local_date + v_days;
    v_start := (v_next_date + v_event.start_time) at time zone 'America/Sao_Paulo';
    v_end := (v_next_date + v_event.end_time) at time zone 'America/Sao_Paulo';
    if v_end <= v_start then v_end := v_end + interval '1 day'; end if;

    insert into public.occurrences
      (event_id, starts_at, ends_at, seats, price_cents, pix_key, location,
       location_place_id, cutoff_hours, open)
    values
      (v_event.id, v_start, v_end, v_event.seats, v_event.price_cents,
       coalesce(nullif(v_event.pix_key, ''), (select s.value from public.settings s where s.key = 'default_pix'), ''),
       v_event.location, v_event.location_place_id, v_event.cutoff_hours, true)
    on conflict (event_id, starts_at) do nothing;
    if found then v_created := v_created + 1; end if;
  end loop;
  return v_created;
end;
$$;

revoke all on function public.create_due_recurring_occurrences() from public, anon, authenticated;
grant execute on function public.create_due_recurring_occurrences() to service_role;

commit;
