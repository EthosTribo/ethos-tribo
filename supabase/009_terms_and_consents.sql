begin;

create table if not exists public.terms_versions (
  version text primary key check (char_length(btrim(version)) between 1 and 30),
  terms_text text not null,
  image_terms_text text not null,
  effective_at timestamptz not null default now(),
  active boolean not null default false,
  created_at timestamptz not null default now()
);

create unique index if not exists terms_versions_one_active_idx
  on public.terms_versions (active)
  where active;

insert into public.terms_versions (
  version, terms_text, image_terms_text, effective_at, active
)
values (
  '1.0',
  'A Ethos Tribo coleta seu nome, telefone/WhatsApp, PIN (guardado somente como hash, nunca em texto aberto), dados de acesso, inscrições e respectivos status. Quando o recurso de pagamento antecipado estiver disponível, também serão tratados os comprovantes e comentários que você enviar. Usamos esses dados para manter seu cadastro, organizar eventos, identificar inscrições, comunicar informações relacionadas aos encontros e conferir pagamentos. O acesso operacional aos dados pessoais é limitado aos admins e ao owner da comunidade. Os dados ficam guardados pelo período [a definir pelo owner], observadas as obrigações legais aplicáveis. Para pedir correção ou remoção dos seus dados, fale com o owner pelo WhatsApp de contato da comunidade, disponível na tela Organizadores; se ainda não estiver configurado, o contato fica [a definir pelo owner]. Pedidos podem estar sujeitos a prazos de retenção obrigatórios.',
  'Ao aceitar esta seção, você autoriza a captação e o uso de fotos e vídeos feitos durante os eventos da Ethos Tribo para divulgação nos canais do grupo [a definir pelo owner]. Você pode revogar a autorização a qualquer momento entrando em contato com o owner pelo WhatsApp configurado na comunidade. A revogação vale para usos futuros; o grupo também avaliará a remoção de publicações anteriores sob seu controle, quando tecnicamente possível. Cópias ou compartilhamentos feitos por terceiros podem não ser recuperáveis.',
  now(),
  true
)
on conflict (version) do nothing;

create table if not exists public.person_terms_acceptances (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.people(id) on delete cascade,
  terms_version text not null references public.terms_versions(version) on delete restrict,
  terms_accepted boolean not null check (terms_accepted),
  image_authorization boolean not null check (image_authorization),
  source text not null check (source in ('signup', 'login')),
  accepted_at timestamptz not null default now()
);
create index if not exists person_terms_acceptances_person_time_idx
  on public.person_terms_acceptances (person_id, accepted_at desc);

alter table public.terms_versions enable row level security;
alter table public.person_terms_acceptances enable row level security;

revoke all on table public.terms_versions, public.person_terms_acceptances
  from public, anon, authenticated;
grant all on table public.terms_versions, public.person_terms_acceptances to service_role;

create or replace function public.create_person_with_terms(
  p_name text,
  p_phone text,
  p_pin_hash text,
  p_terms_version text,
  p_terms_accepted boolean,
  p_image_authorization boolean
)
returns table (id uuid, name text, phone text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_person public.people%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Operação disponível somente pelo backend autenticado.'
      using errcode = '42501';
  end if;
  if not coalesce(p_terms_accepted, false) or not coalesce(p_image_authorization, false) then
    raise exception 'É necessário aceitar os termos e autorizar o uso de imagem.'
      using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.terms_versions t
    where t.version = p_terms_version and t.active
  ) then
    raise exception 'A versão vigente dos termos não está disponível.'
      using errcode = '22023';
  end if;

  insert into public.people (name, phone, pin_hash)
  values (p_name, p_phone, p_pin_hash)
  returning * into v_person;

  insert into public.person_terms_acceptances (
    person_id, terms_version, terms_accepted, image_authorization, source
  )
  values (v_person.id, p_terms_version, true, true, 'signup');

  return query select v_person.id, v_person.name, v_person.phone;
end;
$$;

revoke all on function public.create_person_with_terms(text, text, text, text, boolean, boolean)
  from public, anon, authenticated;
grant execute on function public.create_person_with_terms(text, text, text, text, boolean, boolean)
  to service_role;

commit;
