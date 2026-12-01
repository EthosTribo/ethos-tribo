-- Qualify registration_id in submit_payment_proof to avoid a collision with
-- the function's RETURNS TABLE output variable.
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
  if p_file_size not between 1 and 5242880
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
