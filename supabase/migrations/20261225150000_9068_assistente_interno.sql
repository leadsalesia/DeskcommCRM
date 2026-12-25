-- manifest: **Assistente interno do CRM.** `assistente_mensagens` (a conversa de cada pessoa com o assistente, com os tokens do turno) e `assistente_pedidos` (cada mudança proposta: a ação resolvida, a prévia que a pessoa confirmou, como desfazer e o estado), as duas só do servidor (RLS sem policy). `cobranca_planos.assistente_pct` (padrão 10) é a parte da franquia em tokens reservada aos pedidos; `fn_fatia_do_assistente` diz o limite e o uso no ciclo; `fn_expurgar_conversa_do_assistente` apaga o que venceu (45 dias, piso de 35), menos o pedido mandado ao time. Idempotente; apêndice igual no `baseline.sql`.
-- 9068: assistente interno (PC-107).
--
-- A IA só PROPÕE: a linha nasce `proposto` com a ação já resolvida pelo servidor
-- e a prévia que a pessoa vai ler. Só o "Confirmar" de quem pediu leva a
-- `executando` (compare-and-set) e daí a `feito` ou `falhou`. `desfazer` guarda o
-- valor anterior. Pedido sob medida (`chamar_o_time`) vira `enviado` e o dono da
-- instalação responde.
--
-- O texto pode citar gente (nome de card, mensagem de grupo): só o servidor lê,
-- filtrado pela organização e pela pessoa da sessão, e vence em 45 dias.

create table if not exists public.assistente_pedidos (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  user_id          uuid references auth.users(id) on delete set null,
  tipo             text not null check (char_length(tipo) between 1 and 40),
  status           text not null default 'proposto'
                   check (status in ('proposto', 'executando', 'feito', 'falhou', 'desfazendo', 'desfeito', 'trocado', 'enviado', 'respondido')),
  acao             jsonb not null,
  desenho          jsonb not null,
  desfazer         jsonb,
  erro             text check (erro is null or char_length(erro) <= 500),
  resposta         text check (resposta is null or char_length(resposta) <= 2000),
  created_at       timestamptz not null default now(),
  confirmado_em    timestamptz,
  desfeito_em      timestamptz,
  respondido_em    timestamptz
);
create index if not exists idx_assistente_pedidos_pessoa
  on public.assistente_pedidos (organization_id, user_id, created_at desc);
create index if not exists idx_assistente_pedidos_do_time
  on public.assistente_pedidos (created_at desc) where status in ('enviado', 'respondido');

create table if not exists public.assistente_mensagens (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  user_id          uuid not null references auth.users(id) on delete cascade,
  papel            text not null check (papel in ('pessoa', 'assistente')),
  conteudo         jsonb not null,
  pedido_id        uuid references public.assistente_pedidos(id) on delete set null,
  tokens           integer not null default 0 check (tokens >= 0),
  -- Verdadeiro só no turno que preparou uma mudança. Tirar dúvida não gasta a fatia.
  desconta         boolean not null default false,
  created_at       timestamptz not null default now()
);
create index if not exists idx_assistente_mensagens_pessoa
  on public.assistente_mensagens (organization_id, user_id, created_at desc);
create index if not exists idx_assistente_mensagens_idade
  on public.assistente_mensagens (created_at);

comment on table public.assistente_pedidos is
  'PC-107 (migration 9068): cada mudança que o assistente interno propôs, com a prévia confirmada e como desfazer. Só o servidor: RLS sem policy.';
comment on table public.assistente_mensagens is
  'PC-107 (migration 9068): a conversa de cada pessoa da equipe com o assistente interno. Vence em 45 dias. Só o servidor: RLS sem policy.';

alter table public.assistente_pedidos enable row level security;
alter table public.assistente_mensagens enable row level security;
revoke all on public.assistente_pedidos, public.assistente_mensagens from public, anon, authenticated;
grant select, insert, update, delete on public.assistente_pedidos, public.assistente_mensagens to service_role;

alter table public.cobranca_planos
  add column if not exists assistente_pct smallint not null default 10;
alter table public.cobranca_planos drop constraint if exists cobranca_planos_assistente_pct_check;
alter table public.cobranca_planos
  add constraint cobranca_planos_assistente_pct_check check (assistente_pct between 0 and 50);

-- A fatia da franquia reservada aos pedidos e quanto dela já saiu no ciclo.
-- `limite` nulo = o plano não tem franquia em tokens (o servidor usa um teto fixo).
create or replace function public.fn_fatia_do_assistente(p_org uuid)
returns table (limite bigint, usados bigint)
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  select
    (select (public.fn_franquia_de_tokens_do_plano(p_org) * p.assistente_pct / 100)::bigint
       from public.cobranca_assinaturas a
       join public.cobranca_planos p on p.id = a.plano_id
      where a.organization_id = p_org),
    (select coalesce(sum(m.tokens), 0)::bigint
       from public.assistente_mensagens m
      where m.organization_id = p_org and m.desconta
        and m.created_at >= public.fn_inicio_do_ciclo_de_ia(p_org));
$$;

create or replace function public.fn_expurgar_conversa_do_assistente(
  p_retencao_dias int default null,
  p_limite int default null
) returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Piso de 35 dias: a conta da fatia soma as mensagens do ciclo, de até 31.
  v_antes timestamptz := now() - make_interval(days => greatest(coalesce(p_retencao_dias, 45), 35));
  v_limite int := least(greatest(coalesce(p_limite, 1000), 1), 10000);
  v_mensagens int;
  v_pedidos int;
begin
  delete from public.assistente_mensagens m
   where m.id in (select x.id from public.assistente_mensagens x
                   where x.created_at < v_antes order by x.created_at limit v_limite);
  get diagnostics v_mensagens = row_count;
  -- O pedido mandado ao time fica: é uma demanda aberta, não conversa.
  delete from public.assistente_pedidos p
   where p.id in (select x.id from public.assistente_pedidos x
                   where x.created_at < v_antes and x.status not in ('enviado', 'respondido')
                   order by x.created_at limit greatest(v_limite - v_mensagens, 0));
  get diagnostics v_pedidos = row_count;
  return v_mensagens + v_pedidos;
end;
$$;

revoke execute on function public.fn_fatia_do_assistente(uuid) from public, anon, authenticated;
revoke execute on function public.fn_expurgar_conversa_do_assistente(int, int) from public, anon, authenticated;
grant execute on function public.fn_fatia_do_assistente(uuid) to service_role;
grant execute on function public.fn_expurgar_conversa_do_assistente(int, int) to service_role;

notify pgrst, 'reload schema';
