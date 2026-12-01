-- Keep the existing payment_proofs row as the primary proof and associate
-- additional private files with that same payment/registration.
alter table public.payment_proofs
  add column if not exists upload_id uuid
    references public.payment_uploads(id) on delete set null;

create unique index if not exists payment_proofs_upload_id_unique
  on public.payment_proofs(upload_id) where upload_id is not null;

create table if not exists public.payment_proof_attachments (
  id uuid primary key default gen_random_uuid(),
  payment_proof_id uuid not null references public.payment_proofs(id) on delete cascade,
  upload_id uuid not null unique references public.payment_uploads(id) on delete cascade,
  storage_path text unique,
  file_name text not null check (char_length(file_name) between 1 and 120),
  content_type text not null
    check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  file_size integer not null check (file_size between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  duplicate_hash boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists payment_proof_attachments_proof
  on public.payment_proof_attachments(payment_proof_id, created_at);
create index if not exists payment_proof_attachments_sha256
  on public.payment_proof_attachments(sha256);
alter table public.payment_proof_attachments enable row level security;
grant all on table public.payment_proof_attachments to service_role;

create or replace function public.queue_payment_attachment_storage_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_storage_path text;
begin
  if tg_op = 'DELETE' then
    v_storage_path := old.storage_path;
  elsif old.storage_path is distinct from new.storage_path then
    v_storage_path := old.storage_path;
  end if;
  if v_storage_path is not null then
    insert into public.payment_storage_cleanup_queue(storage_path)
    values (v_storage_path)
    on conflict (storage_path) do nothing;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.queue_payment_attachment_storage_change() from public, anon, authenticated;
drop trigger if exists payment_proof_attachment_storage_change on public.payment_proof_attachments;
create trigger payment_proof_attachment_storage_change
  after update of storage_path or delete on public.payment_proof_attachments
  for each row execute function public.queue_payment_attachment_storage_change();

-- A dedicated force-new flag lets the same authenticated payment session
-- create at most two additional upload slots without replacing its first slot.
create or replace function public.create_payment_upload(
  p_occurrence_id uuid,
  p_person_id uuid,
  p_storage_path text,
  p_registration_id uuid,
  p_reservation_id uuid,
  p_force_new boolean
)
returns table (upload_id uuid, expires_at timestamptz, storage_path text, reused boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_proof public.payment_proofs%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_existing public.payment_uploads%rowtype;
  v_allowed boolean;
  v_active_uploads integer;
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
    if not coalesce(p_force_new, false) then
      select pu.* into v_existing from public.payment_uploads pu
      where pu.reservation_id = p_reservation_id and pu.person_id = p_person_id
        and pu.status = 'created' and pu.expires_at > now()
      order by pu.created_at desc limit 1 for update;
      if found then
        return query select v_existing.id, v_existing.expires_at, v_existing.storage_path, true;
        return;
      end if;
    end if;
    if not v_reservation.upload_rate_checked then
      v_allowed := public.consume_payment_upload_attempt(p_person_id);
      if not v_allowed then
        raise exception 'Limite de envio atingido. Aguarde uma hora antes de tentar novamente.' using errcode = 'P0001';
      end if;
      update public.payment_reservations set upload_rate_checked = true
      where id = v_reservation.id;
    end if;
    if p_force_new then
      select count(*) into v_active_uploads from public.payment_uploads pu
      where pu.reservation_id = p_reservation_id and pu.person_id = p_person_id
        and pu.status = 'created' and pu.expires_at > now();
      if v_active_uploads >= 3 then
        raise exception 'O envio já atingiu o limite de 3 comprovantes.' using errcode = '22023';
      end if;
    end if;
  elsif p_registration_id is not null then
    select r.* into v_registration from public.registrations r
    where r.id = p_registration_id and r.occurrence_id = p_occurrence_id
      and r.person_id = p_person_id and r.situation = 'confirmed' and r.payment = 'pending'
    for update;
    if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
    select pp.* into v_proof from public.payment_proofs pp
    where pp.registration_id = p_registration_id for update;
    if not found then
      if v_registration.promoted_at is null then
        raise exception 'O envio de comprovante não está disponível para esta inscrição.' using errcode = 'P0001';
      end if;
    elsif v_proof.status <> 'rejected' or v_proof.resubmit_until <= now() then
      raise exception 'O prazo para reenviar o comprovante terminou.' using errcode = 'P0001';
    end if;
    if not coalesce(p_force_new, false) then
      select pu.* into v_existing from public.payment_uploads pu
      where pu.registration_id = p_registration_id and pu.person_id = p_person_id
        and pu.status = 'created' and pu.expires_at > now()
      order by pu.created_at desc limit 1 for update;
      if found then
        return query select v_existing.id, v_existing.expires_at, v_existing.storage_path, true;
        return;
      end if;
    else
      select count(*) into v_active_uploads from public.payment_uploads pu
      where pu.registration_id = p_registration_id and pu.person_id = p_person_id
        and pu.status = 'created' and pu.expires_at > now();
      if v_active_uploads >= 3 then
        raise exception 'O envio já atingiu o limite de 3 comprovantes.' using errcode = '22023';
      end if;
    end if;
    v_allowed := public.consume_payment_upload_attempt(p_person_id);
    if not v_allowed then
      raise exception 'Limite de envio atingido. Aguarde uma hora antes de tentar novamente.' using errcode = 'P0001';
    end if;
  else
    raise exception 'Upload sem reserva ou inscrição válida.' using errcode = '22023';
  end if;

  insert into public.payment_uploads (
    occurrence_id, person_id, reservation_id, registration_id, storage_path, expires_at
  ) values (
    p_occurrence_id, p_person_id, p_reservation_id, p_registration_id, p_storage_path,
    least(now() + interval '10 minutes',
      coalesce(v_reservation.expires_at, now() + interval '10 minutes'))
  ) returning id, payment_uploads.expires_at, payment_uploads.storage_path
    into upload_id, expires_at, storage_path;
  reused := false;
  return next;
end;
$$;
revoke all on function public.create_payment_upload(uuid, uuid, text, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.create_payment_upload(uuid, uuid, text, uuid, uuid, boolean) to service_role;

create or replace function public.submit_payment_proofs_batch(
  p_primary_upload_id uuid,
  p_person_id uuid,
  p_files jsonb,
  p_comment text
)
returns table (registration_id uuid, status text, duplicate_hash boolean, idempotent boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_file jsonb;
  v_primary_file jsonb;
  v_upload public.payment_uploads%rowtype;
  v_primary_upload public.payment_uploads%rowtype;
  v_existing_proof public.payment_proofs%rowtype;
  v_proof public.payment_proofs%rowtype;
  v_registration_id uuid;
  v_status text;
  v_duplicate_hash boolean;
  v_file_count integer;
  v_locked_count integer := 0;
  v_total_size bigint;
  v_upload_ids uuid[];
  v_saved_upload_ids uuid[];
  v_expected_upload_ids uuid[];
  v_upload_id uuid;
  v_item record;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  if p_files is null or jsonb_typeof(p_files) <> 'array'
    or jsonb_array_length(p_files) not between 1 and 3
    or char_length(coalesce(p_comment, '')) > 500 then
    raise exception 'Envie de 1 a 3 comprovantes e um comentário de até 500 caracteres.' using errcode = '22023';
  end if;
  select count(*), count(distinct (item->>'upload_id')::uuid),
         coalesce(sum((item->>'file_size')::bigint), 0),
         array_agg((item->>'upload_id')::uuid)
  into v_file_count, v_locked_count, v_total_size, v_upload_ids
  from jsonb_array_elements(p_files) as entries(item);
  if v_file_count <> v_locked_count or v_total_size > 15728640
    or not (p_primary_upload_id = any(v_upload_ids)) then
    raise exception 'A lista de comprovantes contém arquivos repetidos ou ultrapassa 15 MB.' using errcode = '22023';
  end if;

  select pu.* into v_primary_upload from public.payment_uploads pu
  where pu.id = p_primary_upload_id and pu.person_id = p_person_id;
  if not found then raise exception 'Upload não encontrado.' using errcode = 'P0002'; end if;

  if v_primary_upload.status = 'submitted' then
    select pp.* into v_existing_proof from public.payment_proofs pp
    where pp.upload_id = p_primary_upload_id;
    if found then
      select coalesce(array_agg(pa.upload_id order by pa.upload_id), array[]::uuid[])
      into v_saved_upload_ids from public.payment_proof_attachments pa
      where pa.payment_proof_id = v_existing_proof.id;
      select coalesce(array_agg(ids.upload_id order by ids.upload_id), array[]::uuid[])
      into v_expected_upload_ids
      from unnest(v_upload_ids) as ids(upload_id)
      where ids.upload_id <> p_primary_upload_id;
      if v_saved_upload_ids = v_expected_upload_ids then
        return query select v_existing_proof.registration_id, v_existing_proof.status,
          v_existing_proof.duplicate_hash, true;
        return;
      end if;
    end if;
    raise exception 'Este lote de comprovantes já foi enviado.' using errcode = '23505';
  end if;
  if v_primary_upload.status <> 'created' or v_primary_upload.expires_at <= now() then
    raise exception 'O envio expirou. Inicie novamente.' using errcode = 'P0001';
  end if;

  v_locked_count := 0;
  for v_item in
    select pu.id from public.payment_uploads pu
    where pu.id = any(v_upload_ids) and pu.person_id = p_person_id
    order by pu.id
    for update
  loop
    v_locked_count := v_locked_count + 1;
  end loop;
  if v_locked_count < v_file_count then
    raise exception 'Um ou mais envios não pertencem a esta conta.' using errcode = '42501';
  end if;

  for v_file in select item from jsonb_array_elements(p_files) as entries(item)
  loop
    v_upload_id := (v_file->>'upload_id')::uuid;
    select pu.* into v_upload from public.payment_uploads pu
    where pu.id = v_upload_id and pu.person_id = p_person_id;
    if not found or v_upload.status <> 'created' or v_upload.expires_at <= now()
      or v_upload.occurrence_id <> v_primary_upload.occurrence_id
      or v_upload.registration_id is distinct from v_primary_upload.registration_id
      or v_upload.reservation_id is distinct from v_primary_upload.reservation_id then
      raise exception 'Os comprovantes não pertencem à mesma inscrição ou o envio expirou.' using errcode = 'P0001';
    end if;
    if (v_file->>'file_size')::integer not between 1 and 5242880
      or v_file->>'content_type' not in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')
      or v_file->>'sha256' !~ '^[0-9a-f]{64}$'
      or char_length(coalesce(v_file->>'file_name', '')) not between 1 and 120 then
      raise exception 'Um dos arquivos possui dados inválidos.' using errcode = '22023';
    end if;
    if v_upload_id = p_primary_upload_id then v_primary_file := v_file; end if;
  end loop;

  if v_primary_upload.registration_id is not null then
    select pp.* into v_existing_proof from public.payment_proofs pp
    where pp.registration_id = v_primary_upload.registration_id for update;
  end if;
  select submitted.registration_id, submitted.status, submitted.duplicate_hash
  into v_registration_id, v_status, v_duplicate_hash
  from public.submit_payment_proof(
    p_primary_upload_id,
    p_person_id,
    v_primary_file->>'file_name',
    v_primary_file->>'content_type',
    (v_primary_file->>'file_size')::integer,
    v_primary_file->>'sha256',
    p_comment,
    coalesce((v_primary_file->>'duplicate_hash')::boolean, false)
  ) submitted;

  select pp.* into v_proof from public.payment_proofs pp
  where pp.registration_id = v_registration_id for update;
  update public.payment_proofs set upload_id = p_primary_upload_id
  where id = v_proof.id;
  if found and v_existing_proof.status = 'rejected' then
    delete from public.payment_proof_attachments
    where payment_proof_id = v_proof.id;
  end if;

  for v_file in select item from jsonb_array_elements(p_files) as entries(item)
  loop
    v_upload_id := (v_file->>'upload_id')::uuid;
    if v_upload_id <> p_primary_upload_id then
      select pu.* into v_upload from public.payment_uploads pu
      where pu.id = v_upload_id;
      insert into public.payment_proof_attachments (
        payment_proof_id, upload_id, storage_path, file_name, content_type,
        file_size, sha256, duplicate_hash
      ) values (
        v_proof.id, v_upload.id, v_upload.storage_path,
        v_file->>'file_name', v_file->>'content_type',
        (v_file->>'file_size')::integer, v_file->>'sha256',
        coalesce((v_file->>'duplicate_hash')::boolean, false)
      );
      update public.payment_uploads set status = 'submitted'
      where id = v_upload.id;
    end if;
  end loop;
  perform public.write_audit('person', p_person_id, 'submit_payment_proof_batch',
    'registration', v_registration_id,
    jsonb_build_object('file_count', v_file_count));
  return query select v_registration_id, v_status, v_duplicate_hash, false;
end;
$$;
revoke all on function public.submit_payment_proofs_batch(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.submit_payment_proofs_batch(uuid, uuid, jsonb, text) to service_role;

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
  update public.payment_proof_attachments set storage_path = null
  where payment_proof_id = v_proof.id and storage_path is not null;
  update public.payment_proofs
  set storage_path = null, status = 'removed', storage_deleted_at = now(), updated_at = now()
  where id = v_proof.id;
  perform public.write_audit('organizer', v_organizer.id, 'remove_payment_proof',
    'registration', p_registration_id, '{}'::jsonb);
  return v_proof.storage_path;
end;
$$;
revoke all on function public.remove_payment_proof(uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_payment_proof(uuid, uuid) to service_role;
