-- Queue-first paid reservations and deterministic waitlist offers.
-- Execute after 011_early_payment_proofs.sql.

alter table public.registrations
  add column if not exists waitlist_offered_at timestamptz,
  add column if not exists waitlist_snoozed_at timestamptz;

alter table public.payment_reservations
  add column if not exists registration_id uuid
    references public.registrations(id) on delete cascade,
  add column if not exists upload_rate_checked boolean not null default false;

create unique index if not exists payment_reservations_one_active_registration
  on public.payment_reservations (registration_id)
  where status = 'active' and registration_id is not null;

-- Preserve both records in the legacy overlap case, but represent them as one
-- confirmed seat and retain the audit trail instead of deleting either record.
do $$
declare
  v_overlap record;
begin
  for v_overlap in
    select pr.id as reservation_id, r.id as registration_id,
           r.situation, r.payment, r.wait_position
    from public.payment_reservations pr
    join public.registrations r
      on r.occurrence_id = pr.occurrence_id and r.person_id = pr.person_id
    where pr.status = 'active'
      and pr.expires_at > now()
      and pr.registration_id is null
      and r.payment = 'pending'
    order by pr.created_at, r.created_at
    for update of pr, r
  loop
    if v_overlap.situation = 'waitlist' then
      update public.registrations
      set situation = 'confirmed', wait_position = null,
          waitlist_offered_at = null, waitlist_snoozed_at = null,
          promoted_at = coalesce(promoted_at, now()),
          notice_seen = false
      where id = v_overlap.registration_id;
    end if;
    update public.payment_reservations
    set registration_id = v_overlap.registration_id
    where id = v_overlap.reservation_id;
    perform public.write_audit(
      'system', null, 'reconcile_active_reservation_waitlist_overlap',
      'registration', v_overlap.registration_id,
      jsonb_build_object(
        'reservation_id', v_overlap.reservation_id,
        'previous_situation', v_overlap.situation,
        'previous_wait_position', v_overlap.wait_position
      )
    );
  end loop;

  insert into public.audit (actor_kind, actor_id, action, target_kind, target_id, details)
  select 'system', null, 'review_active_reservation_overlap',
         'registration', r.id,
         jsonb_build_object('reservation_id', pr.id, 'payment', r.payment)
  from public.payment_reservations pr
  join public.registrations r
    on r.occurrence_id = pr.occurrence_id and r.person_id = pr.person_id
  where pr.status = 'active' and pr.expires_at > now()
    and pr.registration_id is null and r.payment = 'paid';
end;
$$;

create or replace function public.advance_occurrence_waitlist(
  p_occurrence_id uuid,
  p_actor_kind text default 'system',
  p_actor_id uuid default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_registration public.registrations%rowtype;
  v_slots integer;
  v_changed integer := 0;
  v_next_position integer;
begin
  select o.* into v_occurrence
  from public.occurrences o
  where o.id = p_occurrence_id
  for update;
  if not found then return 0; end if;

  for v_reservation in
    select pr.* from public.payment_reservations pr
    where pr.occurrence_id = p_occurrence_id
      and pr.status = 'active' and pr.expires_at <= now()
    order by pr.expires_at
    for update
  loop
    update public.payment_reservations
    set status = 'expired'
    where id = v_reservation.id;
    insert into public.payment_storage_cleanup_queue (storage_path)
    select pu.storage_path from public.payment_uploads pu
    where pu.reservation_id = v_reservation.id and pu.status = 'created'
    on conflict (storage_path) do nothing;
    update public.payment_uploads
    set status = 'expired'
    where reservation_id = v_reservation.id and status = 'created';
    if v_reservation.registration_id is not null then
      select r.* into v_registration
      from public.registrations r
      where r.id = v_reservation.registration_id
      for update;
      if found and v_registration.situation = 'confirmed'
        and v_registration.payment = 'pending'
        and not exists (
          select 1 from public.payment_proofs pp
          where pp.registration_id = v_registration.id
            and pp.status in ('pending', 'approved', 'rejected')
        ) then
        select coalesce(max(r.wait_position), 0) + 1 into v_next_position
        from public.registrations r
        where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist';
        update public.registrations
        set situation = 'waitlist', wait_position = v_next_position,
            waitlist_offered_at = null, waitlist_snoozed_at = now(),
            promoted_at = null, notice_seen = true
        where id = v_registration.id;
      end if;
    end if;

    perform public.write_audit(
      'system', null, 'expire_payment_reservation', 'payment_reservation',
      v_reservation.id,
      jsonb_build_object('occurrence_id', p_occurrence_id,
                         'registration_id', v_reservation.registration_id)
    );
    v_changed := v_changed + 1;
  end loop;

  if v_occurrence.price_cents > 0 then
    select v_occurrence.seats
      - (select count(*) from public.registrations r
         where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed')
      - (select count(*) from public.payment_reservations pr
         where pr.occurrence_id = p_occurrence_id and pr.status = 'active'
           and pr.expires_at > now() and pr.registration_id is null)
      - (select count(*) from public.registrations r
         where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist'
           and r.waitlist_offered_at is not null)
    into v_slots;

    while v_slots > 0 loop
      select r.* into v_registration
      from public.registrations r
      where r.occurrence_id = p_occurrence_id
        and r.situation = 'waitlist' and r.waitlist_offered_at is null
        and r.waitlist_snoozed_at is null
      order by r.wait_position, r.created_at
      limit 1
      for update;
      exit when not found;

      update public.registrations
      set waitlist_offered_at = now()
      where id = v_registration.id;
      perform public.write_audit(
        p_actor_kind, p_actor_id, 'offer_waitlist_vacancy',
        'registration', v_registration.id,
        jsonb_build_object('occurrence_id', p_occurrence_id,
                           'wait_position', v_registration.wait_position)
      );
      v_slots := v_slots - 1;
      v_changed := v_changed + 1;
    end loop;
  else
    loop
      select count(*) into v_slots
      from public.registrations r
      where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed';
      exit when v_slots >= v_occurrence.seats;

      select r.* into v_registration
      from public.registrations r
      where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist'
      order by r.wait_position, r.created_at
      limit 1
      for update;
      exit when not found;

      update public.registrations
      set situation = 'confirmed', payment = 'pending', paid_at = null,
          paid_by = null, wait_position = null, waitlist_offered_at = null,
          waitlist_snoozed_at = null,
          promoted_at = now(), notice_seen = false
      where id = v_registration.id;
      update public.registrations
      set wait_position = wait_position - 1
      where occurrence_id = p_occurrence_id and situation = 'waitlist'
        and wait_position > v_registration.wait_position;
      perform public.write_audit(
        p_actor_kind, p_actor_id, 'promote_waitlist',
        'registration', v_registration.id,
        jsonb_build_object('occurrence_id', p_occurrence_id, 'automatic', true)
      );
      v_changed := v_changed + 1;
    end loop;
  end if;
  return v_changed;
end;
$$;

create or replace function public.promote_next_waitlisted(
  p_occurrence_id uuid, p_actor_kind text, p_actor_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_person_id uuid;
begin
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id;
  if not found then return null; end if;
  perform public.advance_occurrence_waitlist(p_occurrence_id, p_actor_kind, p_actor_id);
  if v_occurrence.price_cents > 0 then
    select r.person_id into v_person_id
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist'
      and r.waitlist_offered_at is not null
    order by r.wait_position, r.created_at limit 1;
  else
    select r.person_id into v_person_id
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.promoted_at is not null
    order by r.promoted_at desc limit 1;
  end if;
  return v_person_id;
end;
$$;

create or replace function public.join_occurrence(p_occurrence_id uuid, p_person_id uuid)
returns table (registration_id uuid, situation text, wait_position integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_registration_id uuid;
  v_situation text;
  v_wait_position integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id and o.open for update;
  if not found then raise exception 'Este evento não está recebendo inscrições.' using errcode = 'P0002'; end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.people p where p.id = p_person_id) then
    raise exception 'Pessoa não encontrada.' using errcode = 'P0002';
  end if;

  perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  select r.* into v_registration from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  for update;
  if found then
    return query select v_registration.id, v_registration.situation, v_registration.wait_position;
    return;
  end if;
  if exists (
    select 1 from public.payment_reservations pr
    where pr.occurrence_id = p_occurrence_id and pr.person_id = p_person_id
      and pr.status = 'active' and pr.expires_at > now()
  ) then
    raise exception 'Você já tem uma vaga reservada neste evento.' using errcode = 'P0001';
  end if;

  select count(*) into v_wait_position from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed';
  if v_wait_position < v_occurrence.seats
    and not exists (select 1 from public.registrations r
      where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist') then
    v_situation := 'confirmed';
    v_wait_position := null;
  else
    select coalesce(max(r.wait_position), 0) + 1 into v_wait_position
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist';
    v_situation := 'waitlist';
  end if;
  insert into public.registrations
    (occurrence_id, person_id, situation, payment, wait_position)
  values (p_occurrence_id, p_person_id, v_situation, 'pending', v_wait_position)
  returning id into v_registration_id;
  perform public.write_audit('person', p_person_id, 'join_event',
    'occurrence', p_occurrence_id, jsonb_build_object('situation', v_situation));
  if v_situation = 'waitlist' then
    perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  end if;
  return query select v_registration_id, v_situation, v_wait_position;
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
  v_registration public.registrations%rowtype;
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
  perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  select r.* into v_registration from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  for update;
  if found then
    if v_registration.situation = 'confirmed' then
      raise exception 'Você já tem uma vaga confirmada ou reservada neste evento.' using errcode = 'P0001';
    end if;
    return query select v_registration.id, v_registration.situation, v_registration.wait_position;
    return;
  end if;
  if exists (
    select 1 from public.payment_reservations pr
    where pr.occurrence_id = p_occurrence_id and pr.person_id = p_person_id
      and pr.status = 'active' and pr.expires_at > now()
  ) then
    raise exception 'Você já tem uma vaga reservada neste evento.' using errcode = 'P0001';
  end if;

  select
    (select count(*) from public.registrations r
     where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed')
    + (select count(*) from public.payment_reservations pr
       where pr.occurrence_id = p_occurrence_id and pr.status = 'active'
         and pr.expires_at > now() and pr.registration_id is null)
  into v_occupied;
  if v_occupied < v_occurrence.seats
    and not exists (select 1 from public.registrations r
      where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist') then
    raise exception 'WAITLIST_AVAILABLE' using errcode = 'P0001';
  end if;

  select coalesce(max(r.wait_position), 0) + 1 into v_wait_position
  from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist';
  insert into public.registrations
    (occurrence_id, person_id, situation, payment, wait_position)
  values (p_occurrence_id, p_person_id, 'waitlist', 'pending', v_wait_position)
  returning id into v_registration_id;
  perform public.write_audit('person', p_person_id, 'join_event',
    'occurrence', p_occurrence_id,
    jsonb_build_object('situation', 'waitlist', 'payment_required', false));
  perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  return query select v_registration_id, 'waitlist'::text, v_wait_position;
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
  v_registration public.registrations%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_confirmed integer;
  v_reserved integer;
  v_waiting integer;
  v_expiry timestamptz;
  v_registration_id uuid;
  v_upload_allowed boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id and o.open for update;
  if not found then raise exception 'Este evento não está recebendo inscrições.' using errcode = 'P0002'; end if;
  if v_occurrence.price_cents <= 0 then
    raise exception 'Este evento não exige pagamento antecipado.' using errcode = '22023';
  end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.people p where p.id = p_person_id) then
    raise exception 'Pessoa não encontrada.' using errcode = 'P0002';
  end if;

  perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  select pr.* into v_reservation
  from public.payment_reservations pr
  where pr.occurrence_id = p_occurrence_id and pr.person_id = p_person_id
    and pr.status = 'active' and pr.expires_at > now()
  for update;
  if found then
    return query select v_reservation.id, v_reservation.expires_at;
    return;
  end if;

  select r.* into v_registration from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  for update;
  if found then
    if v_registration.situation <> 'waitlist' or v_registration.waitlist_offered_at is null then
      raise exception 'WAITLIST_NOT_ELIGIBLE' using errcode = 'P0001';
    end if;
    v_registration_id := v_registration.id;
    update public.registrations
    set situation = 'confirmed', wait_position = null, waitlist_offered_at = null,
        waitlist_snoozed_at = null, promoted_at = now(), notice_seen = false
    where id = v_registration.id;
    update public.registrations
    set wait_position = wait_position - 1
    where occurrence_id = p_occurrence_id and situation = 'waitlist'
      and wait_position > v_registration.wait_position;
  else
    select count(*) into v_waiting
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist';
    if v_waiting > 0 then
      raise exception 'WAITLIST_PRIORITY' using errcode = 'P0001';
    end if;
  end if;

  select count(*) into v_confirmed
  from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.situation = 'confirmed';
  if v_registration_id is not null then
    v_confirmed := v_confirmed - 1;
  end if;
  select count(*) into v_reserved
  from public.payment_reservations pr
  where pr.occurrence_id = p_occurrence_id and pr.status = 'active'
    and pr.expires_at > now() and pr.registration_id is null;
  if v_confirmed + v_reserved >= v_occurrence.seats then
    raise exception 'EVENT_FULL' using errcode = 'P0001';
  end if;

  v_expiry := least(
    now() + make_interval(mins => v_occurrence.payment_reservation_minutes),
    v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours)
  );
  v_upload_allowed := public.consume_payment_upload_attempt(p_person_id);
  if not v_upload_allowed then
    raise exception 'Limite de envio atingido. Aguarde uma hora antes de tentar novamente.' using errcode = 'P0001';
  end if;
  insert into public.payment_reservations
    (occurrence_id, person_id, registration_id, expires_at, upload_rate_checked)
  values (p_occurrence_id, p_person_id, v_registration_id, v_expiry, true)
  returning id, payment_reservations.expires_at into reservation_id, expires_at;
  perform public.write_audit(
    'person', p_person_id, 'accept_waitlist_offer',
    'payment_reservation', reservation_id,
    jsonb_build_object('occurrence_id', p_occurrence_id,
                       'registration_id', v_registration_id,
                       'expires_at', expires_at)
  );
  perform public.advance_occurrence_waitlist(p_occurrence_id, 'system', null);
  return next;
end;
$$;

create or replace function public.reserve_waitlist_registration(
  p_registration_id uuid, p_organizer_id uuid, p_override_priority boolean default false
)
returns table (reservation_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_existing public.payment_reservations%rowtype;
  v_revoked public.registrations%rowtype;
  v_person_name text;
  v_expiry timestamptz;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id;
  if not found then raise exception 'Inscrição da lista de espera não encontrada.' using errcode = 'P0002'; end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = v_registration.occurrence_id for update;
  if not found then raise exception 'Evento não encontrado.' using errcode = 'P0002'; end if;
  perform public.advance_occurrence_waitlist(v_occurrence.id, 'system', null);
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id for update;
  if not found then raise exception 'Inscrição da lista de espera não encontrada.' using errcode = 'P0002'; end if;
  select pr.* into v_existing from public.payment_reservations pr
  where pr.occurrence_id = v_occurrence.id and pr.person_id = v_registration.person_id
    and pr.status = 'active' and pr.expires_at > now()
  for update;
  if found then return query select v_existing.id, v_existing.expires_at; return; end if;
  if v_registration.situation <> 'waitlist' then
    raise exception 'Esta pessoa não está mais na lista de espera.' using errcode = 'P0001';
  end if;
  select p.name into v_person_name
  from public.people p where p.id = v_registration.person_id;
  if v_occurrence.price_cents <= 0 then
    raise exception 'A reserva manual de pagamento só vale para eventos pagos.' using errcode = '22023';
  end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  if v_registration.waitlist_offered_at is null
    and not coalesce(p_override_priority, false) and exists (
    select 1 from public.registrations r
    where r.occurrence_id = v_occurrence.id and r.situation = 'waitlist'
      and r.wait_position < v_registration.wait_position
      and r.waitlist_snoozed_at is null
  ) then
    raise exception 'A ordem da lista exige confirmação explícita para passar à frente.' using errcode = 'P0001';
  end if;
  if v_registration.waitlist_offered_at is null and coalesce(p_override_priority, false) then
    select r.* into v_revoked
    from public.registrations r
    where r.occurrence_id = v_occurrence.id and r.situation = 'waitlist'
      and r.waitlist_offered_at is not null
      and r.wait_position < v_registration.wait_position
    order by r.wait_position desc
    limit 1 for update;
    if found then
      update public.registrations set waitlist_offered_at = null where id = v_revoked.id;
      perform public.write_audit(
        'organizer', v_organizer.id, 'revoke_waitlist_offer_override',
        'registration', v_revoked.id,
        jsonb_build_object('occurrence_id', v_occurrence.id,
                           'replacement_registration_id', v_registration.id)
      );
    end if;
  end if;

  if (
    (select count(*) from public.registrations r
     where r.occurrence_id = v_occurrence.id and r.situation = 'confirmed')
    + (select count(*) from public.payment_reservations pr
       where pr.occurrence_id = v_occurrence.id and pr.status = 'active'
         and pr.expires_at > now() and pr.registration_id is null)
    + (select count(*) from public.registrations r
       where r.occurrence_id = v_occurrence.id and r.situation = 'waitlist'
         and r.waitlist_offered_at is not null
         and r.id <> v_registration.id)
  ) >= v_occurrence.seats then
    raise exception 'Não há uma vaga disponível para reserva.' using errcode = 'P0001';
  end if;

  update public.registrations
  set situation = 'confirmed', wait_position = null, waitlist_offered_at = null,
      waitlist_snoozed_at = null, promoted_at = now(), notice_seen = false
  where id = v_registration.id;
  update public.registrations
  set wait_position = wait_position - 1
  where occurrence_id = v_occurrence.id and situation = 'waitlist'
    and wait_position > v_registration.wait_position;
  v_expiry := least(
    now() + make_interval(mins => v_occurrence.payment_reservation_minutes),
    v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours)
  );
  insert into public.payment_reservations
    (occurrence_id, person_id, registration_id, expires_at)
  values (v_occurrence.id, v_registration.person_id, v_registration.id, v_expiry)
  returning id, payment_reservations.expires_at into reservation_id, expires_at;
  perform public.write_audit(
    'organizer', v_organizer.id, 'manual_waitlist_reservation',
    'registration', v_registration.id,
    jsonb_build_object(
      'occurrence_id', v_occurrence.id, 'reservation_id', reservation_id,
      'person_name', v_person_name,
      'wait_position', v_registration.wait_position,
      'override_priority', coalesce(p_override_priority, false),
      'expires_at', expires_at
    )
  );
  perform public.advance_occurrence_waitlist(v_occurrence.id, 'system', null);
  return next;
end;
$$;

create or replace function public.cancel_payment_reservation(
  p_reservation_id uuid, p_organizer_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_reservation public.payment_reservations%rowtype;
  v_person_name text;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select pr.* into v_reservation from public.payment_reservations pr
  where pr.id = p_reservation_id;
  if not found then raise exception 'Reserva não encontrada.' using errcode = 'P0002'; end if;
  perform 1 from public.occurrences o where o.id = v_reservation.occurrence_id for update;
  select pr.* into v_reservation from public.payment_reservations pr
  where pr.id = p_reservation_id for update;
  if not found then raise exception 'Reserva não encontrada.' using errcode = 'P0002'; end if;
  select p.name into v_person_name from public.people p where p.id = v_reservation.person_id;
  if v_reservation.status <> 'active' then
    raise exception 'Esta reserva já foi concluída ou encerrada.' using errcode = 'P0001';
  end if;
  update public.payment_reservations set status = 'cancelled'
  where id = v_reservation.id;
  insert into public.payment_storage_cleanup_queue (storage_path)
  select pu.storage_path from public.payment_uploads pu
  where pu.reservation_id = v_reservation.id and pu.status = 'created'
  on conflict (storage_path) do nothing;
  update public.payment_uploads set status = 'expired'
  where reservation_id = v_reservation.id and status = 'created';
  if v_reservation.registration_id is not null then
    update public.registrations r
    set situation = 'waitlist',
        wait_position = (select coalesce(max(other.wait_position), 0) + 1
                        from public.registrations other
                        where other.occurrence_id = r.occurrence_id
                          and other.situation = 'waitlist'),
        waitlist_offered_at = null, waitlist_snoozed_at = now(),
        promoted_at = null, notice_seen = true
    where r.id = v_reservation.registration_id
      and r.situation = 'confirmed' and r.payment = 'pending'
      and not exists (select 1 from public.payment_proofs pp
        where pp.registration_id = r.id and pp.status in ('pending', 'approved', 'rejected'));
  end if;
  perform public.write_audit(
    'organizer', v_organizer.id, 'cancel_payment_reservation',
    'payment_reservation', v_reservation.id,
    jsonb_build_object('occurrence_id', v_reservation.occurrence_id,
                       'registration_id', v_reservation.registration_id,
                       'person_name', v_person_name)
  );
  perform public.advance_occurrence_waitlist(v_reservation.occurrence_id, 'system', null);
end;
$$;

create or replace function public.reorder_waitlist_registration(
  p_registration_id uuid, p_organizer_id uuid, p_new_position integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_offer public.registrations%rowtype;
  v_person_name text;
  v_queue_size integer;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id;
  if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = v_registration.occurrence_id for update;
  if not found then raise exception 'Evento não encontrado.' using errcode = 'P0002'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id for update;
  if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
  if v_registration.situation <> 'waitlist' then
    raise exception 'Só é possível alterar a posição de quem está na espera.' using errcode = 'P0001';
  end if;
  select count(*) into v_queue_size from public.registrations r
  where r.occurrence_id = v_occurrence.id and r.situation = 'waitlist';
  if p_new_position not between 1 and v_queue_size then
    raise exception 'A posição informada não existe na fila.' using errcode = '22023';
  end if;
  select p.name into v_person_name from public.people p where p.id = v_registration.person_id;
  if p_new_position = v_registration.wait_position then return; end if;

  for v_offer in
    select r.* from public.registrations r
    where r.occurrence_id = v_occurrence.id and r.situation = 'waitlist'
      and r.waitlist_offered_at is not null
    for update
  loop
    update public.registrations set waitlist_offered_at = null where id = v_offer.id;
    perform public.write_audit(
      'organizer', v_organizer.id, 'revoke_waitlist_offer_reordered',
      'registration', v_offer.id,
      jsonb_build_object('occurrence_id', v_occurrence.id,
                         'reordered_registration_id', v_registration.id)
    );
  end loop;

  if p_new_position < v_registration.wait_position then
    update public.registrations
    set wait_position = wait_position + 1
    where occurrence_id = v_occurrence.id and situation = 'waitlist'
      and id <> v_registration.id
      and wait_position >= p_new_position
      and wait_position < v_registration.wait_position;
  else
    update public.registrations
    set wait_position = wait_position - 1
    where occurrence_id = v_occurrence.id and situation = 'waitlist'
      and id <> v_registration.id
      and wait_position > v_registration.wait_position
      and wait_position <= p_new_position;
  end if;
  update public.registrations set wait_position = p_new_position
  where id = v_registration.id;
  perform public.write_audit(
    'organizer', v_organizer.id, 'reorder_waitlist',
    'registration', v_registration.id,
    jsonb_build_object('occurrence_id', v_occurrence.id,
                       'person_name', v_person_name,
                       'previous_position', v_registration.wait_position,
                       'new_position', p_new_position)
  );
  perform public.advance_occurrence_waitlist(v_occurrence.id, 'system', null);
end;
$$;

create or replace function public.expire_payment_reservations()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence_id uuid;
  v_count integer;
  v_expired integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  for v_occurrence_id in
    select distinct pr.occurrence_id
    from public.payment_reservations pr
    where pr.status = 'active' and pr.expires_at <= now()
    order by pr.occurrence_id
  loop
    select count(*) into v_count from public.payment_reservations pr
    where pr.occurrence_id = v_occurrence_id
      and pr.status = 'active' and pr.expires_at <= now();
    perform public.advance_occurrence_waitlist(v_occurrence_id, 'system', null);
    v_expired := v_expired + v_count;
  end loop;
  return v_expired;
end;
$$;

create or replace function public.leave_occurrence(p_occurrence_id uuid, p_person_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_occurrence public.occurrences%rowtype;
  v_registration public.registrations%rowtype;
  v_promoted_person uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.' using errcode = '42501';
  end if;
  select o.* into v_occurrence from public.occurrences o
  where o.id = p_occurrence_id for update;
  if not found then raise exception 'Evento não encontrado.' using errcode = 'P0002'; end if;
  select r.* into v_registration from public.registrations r
  where r.occurrence_id = p_occurrence_id and r.person_id = p_person_id
  for update;
  if not found then raise exception 'Sua inscrição não foi encontrada.' using errcode = 'P0002'; end if;
  if v_registration.situation = 'confirmed' and v_registration.payment = 'paid' then
    raise exception 'Como você já pagou, fale com o organizador para combinar a retirada e o reembolso.'
      using errcode = 'P0001';
  end if;
  if v_occurrence.starts_at - make_interval(hours => v_occurrence.cutoff_hours) <= now() then
    raise exception 'As inscrições e desistências deste evento já fecharam.' using errcode = 'P0001';
  end if;
  delete from public.registrations where id = v_registration.id;
  if v_registration.situation = 'waitlist' then
    update public.registrations set wait_position = wait_position - 1
    where occurrence_id = p_occurrence_id and situation = 'waitlist'
      and wait_position > v_registration.wait_position;
  end if;
  perform public.write_audit('person', p_person_id, 'leave_event',
    'occurrence', p_occurrence_id,
    jsonb_build_object('registration_id', v_registration.id));
  perform public.advance_occurrence_waitlist(p_occurrence_id, 'person', p_person_id);
  if v_occurrence.price_cents > 0 then
    select r.person_id into v_promoted_person
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.situation = 'waitlist'
      and r.waitlist_offered_at is not null
    order by r.wait_position limit 1;
  else
    select r.person_id into v_promoted_person
    from public.registrations r
    where r.occurrence_id = p_occurrence_id and r.promoted_at is not null
    order by r.promoted_at desc limit 1;
  end if;
  return v_promoted_person;
end;
$$;

create or replace function public.remove_registration(
  p_registration_id uuid, p_organizer_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_registration public.registrations%rowtype;
  v_promoted_person uuid;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id;
  if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
  perform 1 from public.occurrences o where o.id = v_registration.occurrence_id for update;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id for update;
  if not found then raise exception 'Inscrição não encontrada.' using errcode = 'P0002'; end if;
  delete from public.registrations where id = v_registration.id;
  if v_registration.situation = 'waitlist' then
    update public.registrations set wait_position = wait_position - 1
    where occurrence_id = v_registration.occurrence_id and situation = 'waitlist'
      and wait_position > v_registration.wait_position;
  end if;
  perform public.write_audit('organizer', v_organizer.id, 'remove_registration',
    'registration', v_registration.id,
    jsonb_build_object('person_id', v_registration.person_id));
  perform public.advance_occurrence_waitlist(v_registration.occurrence_id, 'organizer', v_organizer.id);
  select r.person_id into v_promoted_person
  from public.registrations r
  where r.occurrence_id = v_registration.occurrence_id
    and ((r.situation = 'waitlist' and r.waitlist_offered_at is not null)
      or (r.situation = 'confirmed' and r.promoted_at is not null))
  order by coalesce(r.waitlist_offered_at, r.promoted_at) desc limit 1;
  return v_promoted_person;
end;
$$;

create or replace function public.set_registration_payment(
  p_registration_id uuid, p_paid boolean, p_organizer_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_registration public.registrations%rowtype;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select r.* into v_registration from public.registrations r
  where r.id = p_registration_id and r.situation = 'confirmed' for update;
  if not found then raise exception 'Inscrição confirmada não encontrada.' using errcode = 'P0002'; end if;
  update public.registrations
  set payment = case when p_paid then 'paid' else 'pending' end,
      paid_at = case when p_paid then now() else null end,
      paid_by = case when p_paid then v_organizer.id else null end
  where id = p_registration_id;
  if p_paid then
    update public.payment_reservations
    set status = 'completed'
    where registration_id = p_registration_id and status = 'active';
  end if;
  perform public.write_audit('organizer', v_organizer.id,
    case when p_paid then 'mark_paid' else 'mark_pending' end,
    'registration', p_registration_id, '{}'::jsonb);
end;
$$;

create or replace function public.remove_person(p_person_id uuid, p_organizer_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organizer public.organizers%rowtype;
  v_person public.people%rowtype;
  v_occurrence_id uuid;
begin
  select o.* into v_organizer from public.organizers o
  where o.id = p_organizer_id and o.active;
  if not found then raise exception 'Acesso exclusivo para organizadores.' using errcode = '42501'; end if;
  select p.* into v_person from public.people p
  where p.id = p_person_id for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'P0002'; end if;

  for v_occurrence_id in
    select ids.occurrence_id from (
      select r.occurrence_id from public.registrations r where r.person_id = p_person_id
      union
      select pr.occurrence_id from public.payment_reservations pr
      where pr.person_id = p_person_id and pr.status = 'active'
    ) ids
    order by ids.occurrence_id
  loop
    perform 1 from public.occurrences o where o.id = v_occurrence_id for update;
    delete from public.registrations r
    where r.occurrence_id = v_occurrence_id and r.person_id = p_person_id;
    delete from public.payment_reservations pr
    where pr.occurrence_id = v_occurrence_id and pr.person_id = p_person_id
      and pr.status = 'active';
    with ordered as (
      select r.id, row_number() over (order by r.wait_position, r.created_at)::integer as position
      from public.registrations r
      where r.occurrence_id = v_occurrence_id and r.situation = 'waitlist'
    )
    update public.registrations r
    set wait_position = ordered.position
    from ordered where ordered.id = r.id;
    perform public.advance_occurrence_waitlist(v_occurrence_id, 'organizer', v_organizer.id);
  end loop;

  perform public.write_audit('organizer', v_organizer.id, 'remove_person',
    'person', p_person_id, jsonb_build_object('name', v_person.name));
  delete from public.people where id = p_person_id;
end;
$$;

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
      where pr.occurrence_id = new.id and pr.status = 'active'
        and pr.expires_at > now() and pr.registration_id is null)
    + (select count(*) from public.registrations r
      where r.occurrence_id = new.id and r.situation = 'waitlist'
        and r.waitlist_offered_at is not null)
  into v_occupied;
  if new.seats < v_occupied then
    raise exception 'O limite não pode ser menor que as vagas ocupadas, reservadas ou oferecidas.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop function if exists public.create_payment_upload(uuid, uuid, text, uuid, uuid);
create function public.create_payment_upload(
  p_occurrence_id uuid,
  p_person_id uuid,
  p_storage_path text,
  p_registration_id uuid default null,
  p_reservation_id uuid default null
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
    select pu.* into v_existing from public.payment_uploads pu
    where pu.reservation_id = p_reservation_id and pu.person_id = p_person_id
      and pu.status = 'created' and pu.expires_at > now()
    order by pu.created_at desc limit 1 for update;
    if found then
      return query select v_existing.id, v_existing.expires_at, v_existing.storage_path, true;
      return;
    end if;
    if not v_reservation.upload_rate_checked then
      v_allowed := public.consume_payment_upload_attempt(p_person_id);
      if not v_allowed then
        raise exception 'Limite de envio atingido. Aguarde uma hora antes de tentar novamente.' using errcode = 'P0001';
      end if;
      update public.payment_reservations set upload_rate_checked = true
      where id = v_reservation.id;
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
    select pu.* into v_existing from public.payment_uploads pu
    where pu.registration_id = p_registration_id and pu.person_id = p_person_id
      and pu.status = 'created' and pu.expires_at > now()
    order by pu.created_at desc limit 1 for update;
    if found then
      return query select v_existing.id, v_existing.expires_at, v_existing.storage_path, true;
      return;
    end if;
  else
    raise exception 'Upload sem reserva ou inscrição válida.' using errcode = '22023';
  end if;

  if p_registration_id is not null then
    v_allowed := public.consume_payment_upload_attempt(p_person_id);
    if not v_allowed then
      raise exception 'Limite de envio atingido. Aguarde uma hora antes de tentar novamente.' using errcode = 'P0001';
    end if;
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
  update public.payment_reservations set status = 'completed'
  where registration_id = v_registration_id and status = 'active';
  perform public.write_audit('person', p_person_id, v_action, 'registration', v_registration_id,
    jsonb_build_object('file_name', left(p_file_name, 120),
                       'duplicate_hash', coalesce(p_duplicate_hash, false)));
  return query select v_registration_id, 'pending'::text, coalesce(p_duplicate_hash, false);
end;
$$;

revoke all on function public.advance_occurrence_waitlist(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.promote_next_waitlisted(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.reserve_waitlist_registration(uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.cancel_payment_reservation(uuid, uuid) from public, anon, authenticated;
revoke all on function public.reorder_waitlist_registration(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.expire_payment_reservations() from public, anon, authenticated;
revoke all on function public.create_payment_upload(uuid, uuid, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) from public, anon, authenticated;
grant execute on function public.advance_occurrence_waitlist(uuid, text, uuid) to service_role;
grant execute on function public.promote_next_waitlisted(uuid, text, uuid) to service_role;
grant execute on function public.reserve_waitlist_registration(uuid, uuid, boolean) to service_role;
grant execute on function public.cancel_payment_reservation(uuid, uuid) to service_role;
grant execute on function public.reorder_waitlist_registration(uuid, uuid, integer) to service_role;
grant execute on function public.expire_payment_reservations() to service_role;
grant execute on function public.create_payment_upload(uuid, uuid, text, uuid, uuid) to service_role;
grant execute on function public.submit_payment_proof(uuid, uuid, text, text, integer, text, text, boolean) to service_role;
grant all on table public.payment_reservations to service_role;

do $$
declare
  v_occurrence_id uuid;
begin
  for v_occurrence_id in select o.id from public.occurrences o order by o.id loop
    with ordered as (
      select r.id, row_number() over (order by r.wait_position, r.created_at)::integer as position
      from public.registrations r
      where r.occurrence_id = v_occurrence_id and r.situation = 'waitlist'
    )
    update public.registrations r
    set wait_position = ordered.position
    from ordered where ordered.id = r.id;
    perform public.advance_occurrence_waitlist(v_occurrence_id, 'system', null);
  end loop;
end;
$$;
