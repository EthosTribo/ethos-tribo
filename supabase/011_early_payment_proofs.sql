-- Pagamento antecipado, reservas atomicas de vagas e comprovantes privados.
-- Execute apos 010_event_location_places.sql.

alter table public.events
  add column if not exists payment_reservation_minutes integer not null default 10
    check (payment_reservation_minutes between 1 and 60),
  add column if not exists proof_retention_days integer not null default 90
    check (proof_retention_days between 1 and 3650),
  add column if not exists proof_resubmit_hours integer not null default 72
    check (proof_resubmit_hours between 1 and 720);

alter table public.occurrences
  add column if not exists payment_reservation_minutes integer not null default 10
    check (payment_reservation_minutes between 1 and 60),
  add column if not exists proof_retention_days integer not null default 90
    check (proof_retention_days between 1 and 3650),
  add column if not exists proof_resubmit_hours integer not null default 72
    check (proof_resubmit_hours between 1 and 720);

insert into public.settings (key, value) values
  ('pix_recipient_name', ''),
  ('pix_recipient_city', ''),
  ('payment_reservation_minutes', '10'),
  ('proof_retention_days', '90'),
  ('proof_resubmit_hours', '72')
on conflict (key) do nothing;

create table if not exists public.payment_reservations (
  id uuid primary key default gen_random_uuid(),
  occurrence_id uuid not null references public.occurrences(id) on delete cascade,
  person_id uuid not null references public.people(id) on delete cascade,
  status text not null default 'active'
    check (status in ('active', 'completed', 'expired', 'cancelled')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create unique index if not exists payment_reservations_one_active_person
  on public.payment_reservations (occurrence_id, person_id) where status = 'active';
create index if not exists payment_reservations_active_occurrence
  on public.payment_reservations (occurrence_id, expires_at) where status = 'active';

create table if not exists public.payment_uploads (
  id uuid primary key default gen_random_uuid(),
  occurrence_id uuid not null references public.occurrences(id) on delete cascade,
  person_id uuid not null references public.people(id) on delete cascade,
  reservation_id uuid references public.payment_reservations(id) on delete cascade,
  registration_id uuid references public.registrations(id) on delete cascade,
  storage_path text not null unique,
  status text not null default 'created'
    check (status in ('created', 'submitted', 'expired')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint payment_uploads_one_target check (
    (reservation_id is not null and registration_id is null)
    or (reservation_id is null and registration_id is not null)
  )
);
create index if not exists payment_uploads_person_created
  on public.payment_uploads (person_id, created_at desc);
create index if not exists payment_uploads_expiration
  on public.payment_uploads (expires_at) where status = 'created';

create table if not exists public.payment_proofs (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null unique references public.registrations(id) on delete cascade,
  storage_path text unique,
  file_name text not null,
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  file_size integer not null check (file_size between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  comment text not null default '' check (char_length(comment) <= 500),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'removed', 'expired')),
  refusal_reason text,
  resubmit_until timestamptz,
  duplicate_hash boolean not null default false,
  submitted_at timestamptz not null default now(),
  decided_at timestamptz,
  storage_deleted_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists payment_proofs_sha256_idx on public.payment_proofs (sha256);
create index if not exists payment_proofs_status_idx on public.payment_proofs (status);

create table if not exists public.payment_upload_rate_limits (
  person_id uuid primary key references public.people(id) on delete cascade,
  window_started_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts between 0 and 5)
);

create table if not exists public.payment_storage_cleanup_queue (
  storage_path text primary key,
  created_at timestamptz not null default now()
);

alter table public.payment_reservations enable row level security;
alter table public.payment_uploads enable row level security;
alter table public.payment_proofs enable row level security;
alter table public.payment_upload_rate_limits enable row level security;
alter table public.payment_storage_cleanup_queue enable row level security;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'payment-proofs',
  'payment-proofs',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']::text[]
)
on conflict (id) do update set
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = excluded.allowed_mime_types;

create or replace function public.queue_payment_storage_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.storage_path is not null then
    insert into public.payment_storage_cleanup_queue (storage_path)
    values (old.storage_path)
    on conflict (storage_path) do nothing;
  end if;
  return old;
end;
$$;

drop trigger if exists payment_proof_storage_delete on public.payment_proofs;
create trigger payment_proof_storage_delete
  after delete on public.payment_proofs
  for each row execute function public.queue_payment_storage_delete();
drop trigger if exists payment_upload_storage_delete on public.payment_uploads;
create trigger payment_upload_storage_delete
  after delete on public.payment_uploads
  for each row execute function public.queue_payment_storage_delete();

create or replace function public.enforce_occurrence_payment_capacity()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_occupied integer;
begin
  if new.seats >= old.seats then return new; end if;
  select
    (select count(*) from public.registrations r
      where r.occurrence_id = new.id and r.situation = 'confirmed')
    + (select count(*) from public.payment_reservations pr
      where pr.occurrence_id = new.id and pr.status = 'active' and pr.expires_at > now())
  into v_occupied;
  if new.seats < v_occupied then
    raise exception 'O limite não pode ser menor que as vagas ocupadas ou reservadas.' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists occurrences_payment_capacity on public.occurrences;
create trigger occurrences_payment_capacity
  before update of seats on public.occurrences
  for each row execute function public.enforce_occurrence_payment_capacity();

create or replace function public.consume_payment_upload_attempt(p_person_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempts integer;
  v_window_started_at timestamptz;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;

  insert into public.payment_upload_rate_limits (person_id, window_started_at, attempts)
  values (p_person_id, now(), 0)
  on conflict (person_id) do nothing;
  select rl.attempts, rl.window_started_at into v_attempts, v_window_started_at
  from public.payment_upload_rate_limits rl
  where rl.person_id = p_person_id
  for update;
  if v_window_started_at <= now() - interval '1 hour' then
    update public.payment_upload_rate_limits
    set window_started_at = now(), attempts = 1
    where person_id = p_person_id;
    return true;
  end if;
  if v_attempts >= 5 then return false; end if;
  update public.payment_upload_rate_limits set attempts = attempts + 1
  where person_id = p_person_id;
  return true;
end;
$$;

create or replace function public.reserve_paid_occurrence(p_occurrence_id uuid, p_person_id uuid)
returns table (reservation_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_confirmed integer;
  v_reserved integer;
  v_expiry timestamptz;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;

  select o.* into v_occurrence
  from public.occurrences o
  where o.id = p_occurrence_id and o.open
  for update;
  if not found then
    raise exception 'Este evento não está recebendo inscrições.' using errcode = 'P0002';
  end if;
  if v_occurrence.price_cents <= 0 then
    raise exception 'Este evento não exige pagamento antecipado.' using errcode = '22023';
  end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.people p where p.id = p_person_id) then
    raise exception 'Pessoa não encontrada.' using errcode = 'P0002';
  end if;
  if exists (
    select 1 from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  ) then
    raise exception 'Você já está na lista deste evento.' using errcode = '23505';
  end if;

  update public.payment_reservations
  set status = 'expired'
  where occurrence_id = p_occurrence_id and status = 'active' and payment_reservations.expires_at <= now();

  select pr.* into v_reservation
  from public.payment_reservations pr
  where pr.occurrence_id = p_occurrence_id
    and pr.person_id = p_person_id
    and pr.status = 'active'
    and pr.expires_at > now()
  for update;
  if found then
    return query select v_reservation.id, v_reservation.expires_at;
    return;
  end if;

  select count(*) into v_confirmed
  from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed';
  select count(*) into v_reserved
  from public.payment_reservations pr
  where pr.occurrence_id = p_occurrence_id and pr.status = 'active' and pr.expires_at > now();
  if v_confirmed + v_reserved >= v_occurrence.seats then
    raise exception 'EVENT_FULL' using errcode = 'P0001';
  end if;

  v_expiry := least(
    now() + make_interval(mins => v_occurrence.payment_reservation_minutes),
    v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours)
  );
  insert into public.payment_reservations (occurrence_id, person_id, expires_at)
  values (p_occurrence_id, p_person_id, v_expiry)
  returning id, payment_reservations.expires_at into reservation_id, expires_at;
  return next;
end;
$$;

create or replace function public.join_paid_waitlist(p_occurrence_id uuid, p_person_id uuid)
returns table (registration_id uuid, situation text, wait_position integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_occupied integer;
  v_wait_position integer;
  v_registration_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id and o.open for update;
  if not found then raise exception 'Evento não encontrado.' using errcode = 'P0002'; end if;
  if v_occurrence.price_cents <= 0 then raise exception 'Este evento não exige este fluxo.' using errcode = '22023'; end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  ) then raise exception 'Você já está na lista deste evento.' using errcode = '23505'; end if;

  update public.payment_reservations set status = 'expired'
  where occurrence_id = p_occurrence_id and status = 'active' and expires_at <= now();
  select
    (select count(*) from public.registrations r where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed')
    + (select count(*) from public.payment_reservations pr where pr.occurrence_id = p_occurrence_id and pr.status = 'active' and pr.expires_at > now())
  into v_occupied;
  if v_occupied < v_occurrence.seats then
    raise exception 'Há uma vaga disponível. Faça o pagamento para se inscrever.' using errcode = 'P0001';
  end if;

  select coalesce(max(r.wait_position), 0) + 1 into v_wait_position
  from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist';
  insert into public.registrations (occurrence_id, person_id, situation, payment, wait_position)
  values (p_occurrence_id, p_person_id, 'waitlist', 'pending', v_wait_position)
  returning id into v_registration_id;
  perform public.write_audit('person', p_person_id, 'join_event',
    'occurrence', p_occurrence_id, jsonb_build_object('situation', 'waitlist', 'payment_required', false));
  return query select v_registration_id, 'waitlist'::text, v_wait_position;
end;
$$;

create or replace function public.create_payment_upload(
  p_occurrence_id uuid,
  p_person_id uuid,
  p_storage_path text,
  p_registration_id uuid default null,
  p_reservation_id uuid default null
)
returns table (upload_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_proof public.payment_proofs%rowtype;
  v_reservation public.payment_reservations%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id for update;
  if not found then raise exception 'Evento não encontrado.' using errcode = 'P0002'; end if;
  if p_reservation_id is not null then
    select pr.* into v_reservation from public.payment_reservations pr
    where pr.id = p_reservation_id and pr.occurrence_id = p_occurrence_id
      and pr.person_id = p_person_id and pr.status = 'active' and pr.expires_at > now()
    for update;
    if not found then raise exception 'A reserva expirou. Tente novamente.' using errcode = 'P0001'; end if;
  elsif p_registration_id is not null then
    select r.* into v_registration from public.registrations r
    where r.id = p_registration_id and r.occurrence_id = p_occurrence_id
      and r.person_id = p_person_id and r.situation = 'confirmed' and r.payment = 'pending'
    for update;
    if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
    select pp.* into v_proof from public.payment_proofs pp
    where pp.registration_id = p_registration_id for update;
    if not found then
      if v_registration.payment <> 'pending' or v_registration.promoted_at is null then
        raise exception 'O envio de comprovante não está disponível para esta inscrição.' using errcode = 'P0001';
      end if;
    elsif v_proof.status <> 'rejected' or v_proof.resubmit_until <= now() then
      raise exception 'O prazo para reenviar o comprovante terminou.' using errcode = 'P0001';
    end if;
  else
    raise exception 'Upload sem reserva ou inscrição válida.' using errcode = '22023';
  end if;

  insert into public.payment_uploads (
    occurrence_id, person_id, reservation_id, registration_id, storage_path, expires_at
  ) values (
    p_occurrence_id, p_person_id, p_reservation_id, p_registration_id, p_storage_path,
    least(now() + interval '10 minutes', coalesce(v_reservation.expires_at, now() + interval '10 minutes'))
  ) returning id, payment_uploads.expires_at into upload_id, expires_at;
  return next;
end;
$$;

create or replace function public.submit_payment_proof(
  p_upload_id uuid,
  p_person_id uuid,
  p_file_name text,
  p_content_type text,
  p_file_size integer,
  p_sha256 text,
  p_comment text,
  p_duplicate_hash boolean
)
returns table (registration_id uuid, status text, duplicate_hash boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_upload public.payment_uploads%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_registration_id uuid;
  v_existing_proof public.payment_proofs%rowtype;
  v_action text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select pu.* into v_upload from public.payment_uploads pu
  where pu.id = p_upload_id and pu.person_id = p_person_id and pu.status = 'created'
    and pu.expires_at > now()
  for update;
  if not found then raise exception 'O envio expirou. Inicie novamente.' using errcode = 'P0001'; end if;
  if p_file_size not between 1 and 5242880
    or p_content_type not in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')
    or p_sha256 !~ '^[0-9a-f]{64}$'
    or char_length(coalesce(p_comment, '')) > 500 then
    raise exception 'Comprovante ou comentário inválido.' using errcode = '22023';
  end if;
  select o.* into v_occurrence from public.occurrences o where o.id = v_upload.occurrence_id for update;
  if v_upload.reservation_id is not null then
    select pr.* into v_reservation from public.payment_reservations pr
    where pr.id = v_upload.reservation_id and pr.person_id = p_person_id
      and pr.status = 'active' and pr.expires_at > now()
    for update;
    if not found then raise exception 'A reserva expirou. Tente novamente.' using errcode = 'P0001'; end if;
    if exists (
      select 1 from public.registrations r
      where r.occurrence_id = v_upload.occurrence_id and r.person_id = p_person_id
    ) then raise exception 'Você já está inscrito neste evento.' using errcode = '23505'; end if;

    insert into public.registrations (occurrence_id, person_id, situation, payment, wait_position)
    values (v_upload.occurrence_id, p_person_id, 'confirmed', 'pending', null)
    returning id into v_registration_id;
    update public.payment_reservations set status = 'completed' where id = v_reservation.id;
    v_action := 'submit_payment_proof';
  else
    v_registration_id := v_upload.registration_id;
    select r.* into v_registration from public.registrations r
    where r.id = v_registration_id and r.person_id = p_person_id
      and r.situation = 'confirmed' and r.payment = 'pending'
    for update;
    if not found then
      raise exception 'O envio de comprovante não está disponível para esta inscrição.' using errcode = 'P0001';
    end if;
    select pp.* into v_existing_proof from public.payment_proofs pp
    where pp.registration_id = v_registration_id for update;
    if not found then
      if v_registration.promoted_at is null then
        raise exception 'O envio de comprovante não está disponível para esta inscrição.' using errcode = 'P0001';
      end if;
      v_action := 'submit_payment_proof';
    elsif v_existing_proof.status <> 'rejected' or v_existing_proof.resubmit_until <= now() then
      raise exception 'O prazo para reenviar o comprovante terminou.' using errcode = 'P0001';
    else
      v_action := 'replace_payment_proof';
    end if;
  end if;

  insert into public.payment_proofs (
    registration_id, storage_path, file_name, content_type, file_size, sha256,
    comment, status, duplicate_hash, submitted_at, decided_at, refusal_reason, resubmit_until,
    storage_deleted_at, updated_at
  ) values (
    v_registration_id, v_upload.storage_path, left(p_file_name, 120), p_content_type, p_file_size,
    p_sha256, coalesce(p_comment, ''), 'pending', coalesce(p_duplicate_hash, false),
    now(), null, null, null, null, now()
  )
  on conflict on constraint payment_proofs_registration_id_key do update set
    storage_path = excluded.storage_path,
    file_name = excluded.file_name,
    content_type = excluded.content_type,
    file_size = excluded.file_size,
    sha256 = excluded.sha256,
    comment = excluded.comment,
    status = 'pending',
    duplicate_hash = excluded.duplicate_hash,
    submitted_at = now(),
    decided_at = null,
    refusal_reason = null,
    resubmit_until = null,
    storage_deleted_at = null,
    updated_at = now();
  update public.payment_uploads set status = 'submitted' where id = v_upload.id;
  if v_upload.reservation_id is not null then
    update public.payment_reservations set status = 'completed' where id = v_reservation.id;
  end if;
  perform public.write_audit('person', p_person_id, v_action, 'registration', v_registration_id,
    jsonb_build_object('file_name', left(p_file_name, 120), 'duplicate_hash', coalesce(p_duplicate_hash, false)));
  return query select v_registration_id, 'pending'::text, coalesce(p_duplicate_hash, false);
end;
$$;

create or replace function public.decide_payment_proof(
  p_registration_id uuid,
  p_organizer_id uuid,
  p_approved boolean,
  p_reason text default ''
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_registration public.registrations%rowtype;
  v_proof public.payment_proofs%rowtype;
  v_resubmit_until timestamptz;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id and r.situation = 'confirmed' for update;
  if not found then raise exception 'Inscrição confirmada não encontrada.' using errcode = 'P0002'; end if;
  select pp.* into v_proof from public.payment_proofs pp
  where pp.registration_id = p_registration_id and pp.status = 'pending' for update;
  if not found then raise exception 'Comprovante aguardando análise não encontrado.' using errcode = 'P0002'; end if;
  if p_approved then
    update public.payment_proofs set status = 'approved', decided_at = now(), updated_at = now()
    where id = v_proof.id;
    update public.registrations set payment = 'paid', paid_at = now(), paid_by = v_organizer.id
    where id = p_registration_id;
    perform public.write_audit('organizer', v_organizer.id, 'approve_payment_proof',
      'registration', p_registration_id, '{}'::jsonb);
  else
    if char_length(btrim(coalesce(p_reason, ''))) not between 1 and 500 then
      raise exception 'Informe o motivo da recusa (até 500 caracteres).' using errcode = '22023';
    end if;
    select now() + make_interval(hours => o.proof_resubmit_hours) into v_resubmit_until
    from public.occurrences o where o.id = v_registration.occurrence_id;
    update public.payment_proofs
    set status = 'rejected', refusal_reason = btrim(p_reason),
      resubmit_until = v_resubmit_until, decided_at = now(), updated_at = now()
    where id = v_proof.id;
    perform public.write_audit('organizer', v_organizer.id, 'reject_payment_proof',
      'registration', p_registration_id,
      jsonb_build_object('reason', btrim(p_reason), 'resubmit_until', v_resubmit_until));
  end if;
end;
$$;

create or replace function public.remove_payment_proof(p_registration_id uuid, p_organizer_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_proof public.payment_proofs%rowtype;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select pp.* into v_proof from public.payment_proofs pp
  where pp.registration_id = p_registration_id and pp.status <> 'removed'
  for update;
  if not found then raise exception 'Comprovante não encontrado.' using errcode = 'P0002'; end if;
  update public.payment_proofs
  set storage_path = null, status = 'removed', storage_deleted_at = now(), updated_at = now()
  where id = v_proof.id;
  perform public.write_audit('organizer', v_organizer.id, 'remove_payment_proof',
    'registration', p_registration_id, '{}'::jsonb);
  return v_proof.storage_path;
end;
$$;

create or replace function public.update_payment_settings(
  p_owner_id uuid,
  p_whatsapp text,
  p_default_pix text,
  p_pix_recipient_name text,
  p_pix_recipient_city text,
  p_reservation_minutes integer,
  p_proof_retention_days integer,
  p_proof_resubmit_hours integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner public.organizers%rowtype;
  v_whatsapp text := regexp_replace(coalesce(p_whatsapp, ''), '\D', '', 'g');
begin
  select o.* into v_owner from public.organizers o
  where o.id = p_owner_id and o.active and o.role = 'owner';
  if not found then raise exception 'Esta ação é exclusiva do owner.' using errcode = '42501'; end if;
  if v_whatsapp <> '' and char_length(v_whatsapp) not between 10 and 15 then
    raise exception 'Confira o número de WhatsApp.' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_pix_recipient_name, ''))) not between 1 and 25
    or char_length(btrim(coalesce(p_pix_recipient_city, ''))) not between 1 and 15 then
    raise exception 'Configure o nome do recebedor (até 25 caracteres) e a cidade (até 15).' using errcode = '22023';
  end if;
  if p_reservation_minutes not between 1 and 60
    or p_proof_retention_days not between 1 and 3650
    or p_proof_resubmit_hours not between 1 and 720 then
    raise exception 'Confira os prazos configurados.' using errcode = '22023';
  end if;
  insert into public.settings (key, value) values
    ('owner_whatsapp', v_whatsapp),
    ('default_pix', left(coalesce(p_default_pix, ''), 200)),
    ('pix_recipient_name', btrim(p_pix_recipient_name)),
    ('pix_recipient_city', btrim(p_pix_recipient_city)),
    ('payment_reservation_minutes', p_reservation_minutes::text),
    ('proof_retention_days', p_proof_retention_days::text),
    ('proof_resubmit_hours', p_proof_resubmit_hours::text)
  on conflict (key) do update set value = excluded.value;
  perform public.write_audit('organizer', v_owner.id, 'update_owner_settings', 'settings', null,
    jsonb_build_object('payment_defaults_updated', true));
end;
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
      (event_id, starts_at, ends_at, seats, price_cents, pix_key, location, cutoff_hours, open,
       payment_reservation_minutes, proof_retention_days, proof_resubmit_hours)
    values
      (v_event.id, v_start, v_end, v_event.seats, v_event.price_cents,
       coalesce(nullif(v_event.pix_key, ''), (select s.value from public.settings s where s.key = 'default_pix'), ''),
       v_event.location, v_event.cutoff_hours, true,
       v_event.payment_reservation_minutes, v_event.proof_retention_days, v_event.proof_resubmit_hours)
    on conflict (event_id, starts_at) do nothing;
    if found then v_created := v_created + 1; end if;
  end loop;
  return v_created;
end;
$$;

revoke all on function public.consume_payment_upload_attempt(uuid) from public, anon, authenticated;
revoke all on function public.reserve_paid_occurrence(uuid, uuid) from public, anon, authenticated;
revoke all on function public.join_paid_waitlist(uuid, uuid) from public, anon, authenticated;
revoke all on function public.create_payment_upload(uuid, uuid, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) from public, anon, authenticated;
revoke all on function public.decide_payment_proof(uuid, uuid, boolean, text) from public, anon, authenticated;
revoke all on function public.remove_payment_proof(uuid, uuid) from public, anon, authenticated;
revoke all on function public.update_payment_settings(uuid, text, text, text, text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.queue_payment_storage_delete() from public, anon, authenticated;
grant execute on function public.consume_payment_upload_attempt(uuid) to service_role;
grant execute on function public.reserve_paid_occurrence(uuid, uuid) to service_role;
grant execute on function public.join_paid_waitlist(uuid, uuid) to service_role;
grant execute on function public.create_payment_upload(uuid, uuid, text, uuid, uuid) to service_role;
grant execute on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) to service_role;
grant execute on function public.decide_payment_proof(uuid, uuid, boolean, text) to service_role;
grant execute on function public.remove_payment_proof(uuid, uuid) to service_role;
grant execute on function public.update_payment_settings(uuid, text, text, text, text, integer, integer, integer) to service_role;

grant all on table public.payment_reservations, public.payment_uploads, public.payment_proofs,
  public.payment_upload_rate_limits, public.payment_storage_cleanup_queue to service_role;
