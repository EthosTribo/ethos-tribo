-- Run against a disposable Supabase/PostgreSQL test database after migration 013.
-- The transaction rolls back every fixture.
begin;
select set_config('request.jwt.claim.role', 'service_role', true);

do $$
declare
  v_modality_id uuid;
  v_event_id uuid;
  v_occurrence_id uuid;
  v_confirmed_person uuid;
  v_first_waiter uuid;
  v_second_waiter uuid;
  v_new_person uuid;
  v_first_registration uuid;
  v_second_registration uuid;
  v_new_registration uuid;
  v_same_new_registration uuid;
  v_new_wait_position integer;
  v_reservation_id uuid;
  v_same_reservation_id uuid;
  v_expires_at timestamptz;
  v_upload_id uuid;
  v_same_upload_id uuid;
  v_storage_path text;
  v_proof_registration uuid;
  v_multi_occurrence uuid;
  v_multi_person uuid;
  v_multi_reservation uuid;
  v_multi_primary_upload uuid;
  v_multi_extra_upload uuid;
  v_multi_registration uuid;
  v_multi_status text;
  v_multi_duplicate boolean;
  v_idempotent boolean;
  v_multi_primary_path text;
  v_multi_extra_path text;
  v_row public.registrations%rowtype;
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and indexname = 'payment_reservations_one_active_person'
      and indexdef ilike 'create unique index%'
  ) or not exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and indexname = 'payment_reservations_one_active_registration'
      and indexdef ilike 'create unique index%'
  ) then
    raise exception 'Missing unique indexes that serialize active reservations.';
  end if;

  insert into public.modalities (name, slug)
  values ('Queue test', 'queue-test-' || gen_random_uuid()::text)
  returning id into v_modality_id;

  insert into public.events
    (name, modality_id, type, weekday, start_time, end_time, seats,
     price_cents, pix_key, location, cutoff_hours, active)
  values
    ('Queue test', v_modality_id, 'sazonal', null, '18:00', '20:00', 2,
     1000, 'test-key', 'Test location', 0, true)
  returning id into v_event_id;

  insert into public.occurrences
    (event_id, starts_at, ends_at, seats, price_cents, pix_key, location,
     cutoff_hours, open, payment_reservation_minutes, proof_retention_days,
     proof_resubmit_hours)
  values
    (v_event_id, now() + interval '2 days', now() + interval '2 days 2 hours',
     2, 1000, 'test-key', 'Test location', 0, true, 10, 90, 72)
  returning id into v_occurrence_id;

  insert into public.people (name, phone, pin_hash)
  values ('Confirmed test', '5511999990001', 'test-hash')
  returning id into v_confirmed_person;
  insert into public.people (name, phone, pin_hash)
  values ('First waiter test', '5511999990002', 'test-hash')
  returning id into v_first_waiter;
  insert into public.people (name, phone, pin_hash)
  values ('Second waiter test', '5511999990003', 'test-hash')
  returning id into v_second_waiter;
  insert into public.people (name, phone, pin_hash)
  values ('New person test', '5511999990004', 'test-hash')
  returning id into v_new_person;

  insert into public.registrations (occurrence_id, person_id, situation, payment)
  values (v_occurrence_id, v_confirmed_person, 'confirmed', 'pending');

  select registration_id into v_first_registration
  from public.join_paid_waitlist(v_occurrence_id, v_first_waiter);
  select registration_id into v_second_registration
  from public.join_paid_waitlist(v_occurrence_id, v_second_waiter);
  perform public.advance_occurrence_waitlist(v_occurrence_id, 'system', null);

  select * into v_row from public.registrations where id = v_first_registration;
  if v_row.waitlist_offered_at is null then
    raise exception 'The first waiter was not offered the available vacancy.';
  end if;
  select * into v_row from public.registrations where id = v_second_registration;
  if v_row.waitlist_offered_at is not null then
    raise exception 'A later waiter received the same single vacancy.';
  end if;

  begin
    perform public.reserve_waitlist_registration(
      v_first_registration, gen_random_uuid(), false
    );
    raise exception 'An unrecognized organizer initiated a reservation.';
  exception when sqlstate '42501' then
    if sqlerrm <> 'Acesso exclusivo para organizadores.' then raise; end if;
  end;

  begin
    perform public.reserve_paid_occurrence(v_occurrence_id, v_new_person);
    raise exception 'A new person bypassed the existing waitlist.';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'WAITLIST_PRIORITY' then raise; end if;
  end;

  select registration_id, wait_position into v_new_registration, v_new_wait_position
  from public.join_paid_waitlist(v_occurrence_id, v_new_person);
  if v_new_wait_position <> 3 then
    raise exception 'The new person was not appended to the end of the queue.';
  end if;
  select registration_id, wait_position into v_same_new_registration, v_new_wait_position
  from public.join_paid_waitlist(v_occurrence_id, v_new_person);
  if v_same_new_registration <> v_new_registration or v_new_wait_position <> 3 then
    raise exception 'Repeating waitlist entry created a duplicate or changed queue order.';
  end if;

  begin
    perform public.reserve_paid_occurrence(v_occurrence_id, v_second_waiter);
    raise exception 'A non-eligible waiter accepted the vacancy.';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'WAITLIST_NOT_ELIGIBLE' then raise; end if;
  end;

  select reservation_id, expires_at into v_reservation_id, v_expires_at
  from public.reserve_paid_occurrence(v_occurrence_id, v_first_waiter);
  select reservation_id into v_same_reservation_id
  from public.reserve_paid_occurrence(v_occurrence_id, v_first_waiter);
  if v_same_reservation_id <> v_reservation_id then
    raise exception 'Repeating reservation created a duplicate.';
  end if;

  update public.payment_reservations
  set expires_at = now() - interval '1 second'
  where id = v_reservation_id;
  perform public.advance_occurrence_waitlist(v_occurrence_id, 'system', null);
  select * into v_row from public.registrations where id = v_second_registration;
  if v_row.waitlist_offered_at is null then
    raise exception 'The next waiter did not receive the expired vacancy.';
  end if;
  select * into v_row from public.registrations where id = v_first_registration;
  if v_row.situation <> 'waitlist' or v_row.waitlist_snoozed_at is null then
    raise exception 'The unpaid reservation was not safely returned to the queue.';
  end if;

  select reservation_id into v_reservation_id
  from public.reserve_paid_occurrence(v_occurrence_id, v_second_waiter);
  v_storage_path := gen_random_uuid()::text || '/' || gen_random_uuid()::text;
  select upload_id, storage_path into v_upload_id, v_storage_path
  from public.create_payment_upload(
    v_occurrence_id, v_second_waiter, v_storage_path, null, v_reservation_id
  );
  select upload_id into v_same_upload_id
  from public.create_payment_upload(
    v_occurrence_id, v_second_waiter,
    gen_random_uuid()::text || '/' || gen_random_uuid()::text,
    null, v_reservation_id
  );
  if v_same_upload_id <> v_upload_id then
    raise exception 'Repeating payment upload setup created a duplicate upload.';
  end if;
  select registration_id into v_proof_registration
  from public.submit_payment_proof(
    v_upload_id, v_second_waiter, 'proof.png', 'image/png', 100,
    repeat('a', 64), '', false
  );
  if v_proof_registration <> v_second_registration then
    raise exception 'Payment proof did not complete the existing waitlist registration.';
  end if;
  if not exists (
    select 1 from public.registrations r
    where r.id = v_second_registration and r.situation = 'confirmed'
      and r.payment = 'pending'
  ) then
    raise exception 'The submitted proof did not keep the accepted registration confirmed.';
  end if;
  if not exists (
    select 1 from public.payment_reservations pr
    where pr.id = v_reservation_id and pr.status = 'completed'
  ) then
    raise exception 'The submitted proof did not complete its reservation.';
  end if;
  if not exists (
    select 1 from public.payment_proofs pp
    where pp.registration_id = v_second_registration
      and pp.file_name = 'proof.png' and pp.storage_path is not null
  ) then
    raise exception 'The existing single-file proof was not preserved.';
  end if;

  begin
    perform public.reserve_paid_occurrence(v_occurrence_id, v_new_person);
    raise exception 'A new person bypassed the remaining waitlist.';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'WAITLIST_PRIORITY' then raise; end if;
  end;

  insert into public.occurrences
    (event_id, starts_at, ends_at, seats, price_cents, pix_key, location,
     cutoff_hours, open, payment_reservation_minutes, proof_retention_days,
     proof_resubmit_hours)
  values
    (v_event_id, now() + interval '3 days', now() + interval '3 days 2 hours',
     1, 1000, 'test-key', 'Test location', 0, true, 10, 90, 72)
  returning id into v_multi_occurrence;
  insert into public.people (name, phone, pin_hash)
  values ('Multiple proof test', '5511999990005', 'test-hash')
  returning id into v_multi_person;

  select reservation_id into v_multi_reservation
  from public.reserve_paid_occurrence(v_multi_occurrence, v_multi_person);
  v_multi_primary_path := gen_random_uuid()::text || '/' || gen_random_uuid()::text;
  select upload_id into v_multi_primary_upload
  from public.create_payment_upload(
    v_multi_occurrence, v_multi_person, v_multi_primary_path, null, v_multi_reservation
  );
  v_multi_extra_path := gen_random_uuid()::text || '/' || gen_random_uuid()::text;
  select upload_id into v_multi_extra_upload
  from public.create_payment_upload(
    v_multi_occurrence, v_multi_person, v_multi_extra_path, null, v_multi_reservation, true
  );

  begin
    perform public.submit_payment_proofs_batch(
      v_multi_primary_upload, v_multi_person,
      jsonb_build_array(
        jsonb_build_object('upload_id', v_multi_primary_upload, 'file_name', 'first.png',
          'content_type', 'image/png', 'file_size', 10485761, 'sha256', repeat('b', 64),
          'duplicate_hash', false),
        jsonb_build_object('upload_id', v_multi_extra_upload, 'file_name', 'second.png',
          'content_type', 'image/png', 'file_size', 100, 'sha256', repeat('c', 64),
          'duplicate_hash', false)
      ), 'Pagamentos para duas pessoas'
    );
    raise exception 'An oversized file was accepted in a multi-proof batch.';
  exception when sqlstate '22023' then
    if sqlerrm not like '%dados inválidos%' then raise; end if;
  end;

  select registration_id, status, duplicate_hash, idempotent
  into v_multi_registration, v_multi_status, v_multi_duplicate, v_idempotent
  from public.submit_payment_proofs_batch(
    v_multi_primary_upload, v_multi_person,
    jsonb_build_array(
      jsonb_build_object('upload_id', v_multi_primary_upload, 'file_name', 'first.png',
        'content_type', 'image/png', 'file_size', 100, 'sha256', repeat('b', 64),
        'duplicate_hash', false),
      jsonb_build_object('upload_id', v_multi_extra_upload, 'file_name', 'second.png',
        'content_type', 'image/png', 'file_size', 100, 'sha256', repeat('c', 64),
        'duplicate_hash', false)
    ), 'Pagamentos para duas pessoas'
  );
  if v_multi_status <> 'pending' or v_idempotent then
    raise exception 'The multi-proof submission did not create one pending payment.';
  end if;
  select idempotent into v_idempotent
  from public.submit_payment_proofs_batch(
    v_multi_primary_upload, v_multi_person,
    jsonb_build_array(
      jsonb_build_object('upload_id', v_multi_primary_upload, 'file_name', 'first.png',
        'content_type', 'image/png', 'file_size', 100, 'sha256', repeat('b', 64),
        'duplicate_hash', false),
      jsonb_build_object('upload_id', v_multi_extra_upload, 'file_name', 'second.png',
        'content_type', 'image/png', 'file_size', 100, 'sha256', repeat('c', 64),
        'duplicate_hash', false)
    ), 'Pagamentos para duas pessoas'
  );
  if not v_idempotent
    or (select count(*) from public.payment_proof_attachments pa
        where pa.payment_proof_id = (select pp.id from public.payment_proofs pp
                                     where pp.registration_id = v_multi_registration)) <> 1
    or (select count(*) from public.payment_proofs pp
        where pp.registration_id = v_multi_registration) <> 1 then
    raise exception 'Retrying the batch duplicated the payment or attachment.';
  end if;
  if not exists (
    select 1 from storage.buckets b
    where b.id = 'payment-proofs' and b.public = false
  ) then
    raise exception 'Payment proof files must remain in a private bucket.';
  end if;
  if not exists (
    select 1 from pg_class c
    where c.oid = 'public.payment_proof_attachments'::regclass and c.relrowsecurity
  ) then
    raise exception 'Payment proof attachment metadata must have row-level security enabled.';
  end if;
end;
$$;

rollback;
