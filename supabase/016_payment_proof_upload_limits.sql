begin;

alter table public.payment_proofs
  drop constraint if exists payment_proofs_file_size_check,
  add constraint payment_proofs_file_size_check check (file_size between 1 and 10485760);

alter table public.payment_proof_attachments
  drop constraint if exists payment_proof_attachments_file_size_check,
  add constraint payment_proof_attachments_file_size_check check (file_size between 1 and 10485760);

update storage.buckets
set file_size_limit = 10485760
where id = 'payment-proofs';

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
  where pu.id = p_upload_id and pu.person_id = p_person_id
    and pu.status = 'created' and pu.expires_at > now() for update;
  if not found then raise exception 'O envio expirou. Inicie novamente.' using errcode = 'P0001'; end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = v_upload.occurrence_id for update;
  if p_file_size not between 1 and 10485760
    or p_content_type not in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')
    or p_sha256 !~ '^[0-9a-f]{64}$'
    or char_length(coalesce(p_comment, '')) > 500 then
    raise exception 'Comprovante ou comentário inválido.' using errcode = '22023';
  end if;

  if v_upload.reservation_id is not null then
    select pr.* into v_reservation from public.payment_reservations pr
    where pr.id = v_upload.reservation_id and pr.person_id = p_person_id
      and pr.status = 'active' and pr.expires_at > now()
    for update;
    if not found then raise exception 'A reserva expirou. Tente novamente.' using errcode = 'P0001'; end if;
    if v_reservation.registration_id is not null then
      select r.* into v_registration from public.registrations r
      where r.id = v_reservation.registration_id and r.person_id = p_person_id
        and r.situation = 'confirmed' and r.payment = 'pending' for update;
      if not found then raise exception 'A inscrição reservada não está mais disponível.' using errcode = 'P0001'; end if;
      v_registration_id := v_registration.id;
    else
      if exists (select 1 from public.registrations r
        where r.occurrence_id = v_upload.occurrence_id and r.person_id = p_person_id) then
        raise exception 'Você já está inscrito neste evento.' using errcode = '23505';
      end if;
      insert into public.registrations (occurrence_id, person_id, situation, payment, wait_position)
      values (v_upload.occurrence_id, p_person_id, 'confirmed', 'pending', null)
      returning id into v_registration_id;
    end if;
    v_action := 'submit_payment_proof';
  else
    v_registration_id := v_upload.registration_id;
    select r.* into v_registration from public.registrations r
    where r.id = v_registration_id and r.person_id = p_person_id
      and r.situation = 'confirmed' and r.payment = 'pending' for update;
    if not found then raise exception 'O envio de comprovante não está disponível para esta inscrição.' using errcode = 'P0001'; end if;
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
    storage_path = excluded.storage_path, file_name = excluded.file_name,
    content_type = excluded.content_type, file_size = excluded.file_size,
    sha256 = excluded.sha256, comment = excluded.comment, status = 'pending',
    duplicate_hash = excluded.duplicate_hash, submitted_at = now(), decided_at = null,
    refusal_reason = null, resubmit_until = null, storage_deleted_at = null, updated_at = now();
  update public.payment_uploads set status = 'submitted' where id = v_upload.id;
  if v_upload.reservation_id is not null then
    update public.payment_reservations set status = 'completed'
    where id = v_reservation.id;
  end if;
  update public.payment_reservations as pr
  set status = 'completed'
  where pr.registration_id = v_registration_id and pr.status = 'active';
  perform public.write_audit('person', p_person_id, v_action, 'registration', v_registration_id,
    jsonb_build_object('file_name', left(p_file_name, 120),
                       'duplicate_hash', coalesce(p_duplicate_hash, false)));
  return query select v_registration_id, 'pending'::text, coalesce(p_duplicate_hash, false);
end;
$$;
revoke all on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) from public, anon, authenticated;
grant execute on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) to service_role;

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
  if v_file_count <> v_locked_count or v_total_size > 31457280
    or not (p_primary_upload_id = any(v_upload_ids)) then
    raise exception 'A lista de comprovantes contém arquivos repetidos ou ultrapassa 30 MB.' using errcode = '22023';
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
    if (v_file->>'file_size')::integer not between 1 and 10485760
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
  perform public.write_audit('person', p_person_id, 'submit_payment_proofs_batch',
    'registration', v_registration_id,
    jsonb_build_object('file_count', v_file_count));
  return query select v_registration_id, v_status, v_duplicate_hash, false;
end;
$$;
revoke all on function public.submit_payment_proofs_batch(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.submit_payment_proofs_batch(uuid, uuid, jsonb, text) to service_role;

commit;
