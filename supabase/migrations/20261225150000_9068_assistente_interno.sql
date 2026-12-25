-- manifest: **Assistente interno do CRM.** `assistente_mensagens` (a conversa de cada pessoa com o assistente, com os tokens do turno) e `assistente_pedidos` (cada mudança proposta: a ação resolvida, a prévia que a pessoa confirmou, como desfazer e o estado), as duas só do servidor (RLS sem policy). `cobranca_planos.assistente_pct` (padrão 10) é a parte da franquia em tokens reservada aos pedidos; `fn_fatia_do_assistente` diz o limite e o uso no ciclo; `fn_tokens_que_contam` tira o gasto do assistente da conta que PARA o atendimento; `fn_expurgar_conversa_do_assistente` apaga o texto em 15 dias e a linha em 45 (pedido mandado ao time: 180). `enquetes_do_grupo.so_postagem` marca a enquete que o assistente criou, que nunca chama ninguém no privado. Idempotente; apêndice igual no `baseline.sql`.
-- 9068: assistente interno (PC-107).
--
-- A IA só PROPÕE: a linha nasce `proposto` com a ação já resolvida pelo servidor
-- e a prévia que a pessoa vai ler. Só o "Confirmar" de quem pediu leva a
-- `executando` (compare-and-set) e daí a `feito` ou `falhou`. `desfazer` guarda o
-- valor anterior. Pedido sob medida (`chamar_o_time`) vira `enviado` e o dono da
-- instalação responde.
--
-- O texto pode citar gente (nome de card, mensagem de grupo): só o servidor lê,
-- filtrado pela organização e pela pessoa da sessão, e o texto some em 15 dias.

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
  'PC-107 (migration 9068): a conversa de cada pessoa da equipe com o assistente interno. O texto some em 15 dias e a linha, com a conta de tokens, em 45. Só o servidor: RLS sem policy.';

alter table public.assistente_pedidos enable row level security;
alter table public.assistente_mensagens enable row level security;
revoke all on public.assistente_pedidos, public.assistente_mensagens from public, anon, authenticated;
grant select, insert, update, delete on public.assistente_pedidos, public.assistente_mensagens to service_role;

alter table public.cobranca_planos
  add column if not exists assistente_pct smallint not null default 10;
alter table public.cobranca_planos drop constraint if exists cobranca_planos_assistente_pct_check;
alter table public.cobranca_planos
  add constraint cobranca_planos_assistente_pct_check check (assistente_pct between 0 and 50);

-- Enquete criada pelo assistente: é só uma postagem. O voto nela nunca entra na
-- abordagem nem no canal de atendimento, e ela não aparece no cadastro de enquetes.
alter table public.enquetes_do_grupo
  add column if not exists so_postagem boolean not null default false;

-- ─── O assistente nunca para o atendimento ─────────────────────────────────
-- Os tokens que contam contra a franquia num período. No plano que CONTINUA, o
-- assistente sai da franquia, como tudo. No plano que PARA no limite, o gasto dele
-- fica fora: senão uma dúvida da equipe deixaria um lead sem resposta. As três
-- funções abaixo são as das migrations 9054 e 9067, lendo por aqui.
create or replace function public.fn_tokens_que_contam(p_org uuid, p_de timestamptz, p_ate timestamptz default 'infinity')
returns bigint
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(sum(coalesce(l.input_tokens, 0) + coalesce(l.output_tokens, 0)), 0)::bigint
    from public.llm_calls l
   where l.organization_id = p_org
     and l.created_at >= p_de
     and l.created_at < p_ate
     and (l.purpose is distinct from 'assistente_interno' or not (select public.fn_ia_para_no_limite(p_org)));
$$;

create or replace function public.fn_tokens_de_ia_do_ciclo(p_org uuid)
returns bigint
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select public.fn_tokens_que_contam(p_org, public.fn_inicio_do_ciclo_de_ia(p_org));
$$;

create or replace function public.fn_credito_em_tokens_disponivel(p_org uuid)
returns bigint
  language plpgsql
  stable
  security invoker
  set search_path = public, pg_temp
as $fn$
declare
  v_franquia  bigint := public.fn_franquia_de_tokens_do_plano(p_org);
  v_atual     timestamptz;
  v_primeiro  timestamptz;
  v_k         integer := 0;
  v_ini       timestamptz;
  v_fim       timestamptz;
  v_sobra     bigint := 0;  -- A: o que sobrou dos créditos pagos no ciclo anterior
  v_novos     bigint;       -- B: pagos no ciclo
  v_usados    bigint;
  v_excesso   bigint;
begin
  -- Plano em dólar (ou sem plano): não há crédito em tokens a somar.
  if v_franquia is null then
    return 0;
  end if;

  select min(c.pago_em)
    into v_primeiro
    from public.ia_creditos c
   where c.organization_id = p_org
     and c.status = 'pago'
     and c.tokens is not null;
  if v_primeiro is null then
    return 0;
  end if;

  v_atual := public.fn_inicio_do_ciclo_de_ia(p_org);
  -- Quantos ciclos para trás caiu o primeiro pagamento (teto de 10 anos).
  while v_atual - make_interval(months => v_k) > v_primeiro and v_k < 120 loop
    v_k := v_k + 1;
  end loop;

  loop
    v_ini := v_atual - make_interval(months => v_k);
    v_fim := case when v_k = 0 then 'infinity'::timestamptz
                  else v_atual - make_interval(months => v_k - 1) end;

    select coalesce(sum(c.tokens), 0)
      into v_novos
      from public.ia_creditos c
     where c.organization_id = p_org
       and c.status = 'pago'
       and c.tokens is not null
       and c.pago_em >= v_ini
       and c.pago_em < v_fim;

    if v_k = 0 then
      return v_sobra + v_novos;
    end if;

    v_usados := public.fn_tokens_que_contam(p_org, v_ini, v_fim);

    v_excesso := greatest(0, v_usados - v_franquia);
    -- O excesso come primeiro o que vence no fim deste ciclo (A); o resto, os
    -- comprados neste ciclo (B). O que sobra de B é o A do ciclo seguinte.
    v_sobra := greatest(0, v_novos - greatest(0, v_excesso - v_sobra));
    v_k := v_k - 1;
  end loop;
end;
$fn$;

create or replace function public.fn_excedente_de_tokens_do_ciclo(p_org uuid, p_ciclos_atras integer default 0)
returns bigint
language plpgsql
stable
set search_path to 'public', 'pg_temp'
as $$
declare
  v_franquia bigint := public.fn_franquia_de_tokens_do_plano(p_org);
  v_atual    timestamptz;
  v_primeiro timestamptz;
  v_alvo     integer := greatest(0, least(coalesce(p_ciclos_atras, 0), 12));
  v_k        integer;
  v_ini      timestamptz;
  v_fim      timestamptz;
  v_sobra    bigint := 0;
  v_novos    bigint;
  v_usados   bigint;
  v_excesso  bigint;
begin
  if v_franquia is null then
    return null;
  end if;
  v_atual := public.fn_inicio_do_ciclo_de_ia(p_org);
  select min(c.pago_em) into v_primeiro
    from public.ia_creditos c
   where c.organization_id = p_org and c.status = 'pago' and c.tokens is not null;
  v_k := v_alvo;
  if v_primeiro is not null then
    while v_atual - make_interval(months => v_k) > v_primeiro and v_k < 120 loop
      v_k := v_k + 1;
    end loop;
  end if;

  loop
    v_ini := v_atual - make_interval(months => v_k);
    v_fim := case when v_k = 0 then 'infinity'::timestamptz
                  else v_atual - make_interval(months => v_k - 1) end;
    select coalesce(sum(c.tokens), 0) into v_novos
      from public.ia_creditos c
     where c.organization_id = p_org and c.status = 'pago' and c.tokens is not null
       and c.pago_em >= v_ini and c.pago_em < v_fim;
    v_usados := public.fn_tokens_que_contam(p_org, v_ini, v_fim);
    v_excesso := greatest(0, v_usados - v_franquia);
    if v_k = v_alvo then
      return greatest(0, v_excesso - v_sobra - v_novos);
    end if;
    v_sobra := greatest(0, v_novos - greatest(0, v_excesso - v_sobra));
    v_k := v_k - 1;
  end loop;
end;
$$;

-- A fatia da franquia reservada aos pedidos e o que já saiu no ciclo: `usados` são
-- os turnos que prepararam uma mudança, `duvidas` os outros. `limite` nulo = o plano
-- não tem franquia em tokens (o servidor usa um teto fixo). `teto_em_dinheiro` = há um
-- limite em dólar que PARA a IA (do plano, ou o orçamento da própria empresa em
-- "bloquear"): ali o gasto do assistente pararia o atendimento, então ele não roda.
create or replace function public.fn_fatia_do_assistente(p_org uuid)
returns table (limite bigint, usados bigint, duvidas bigint, teto_em_dinheiro boolean)
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  select
    (select (public.fn_franquia_de_tokens_do_plano(p_org) * p.assistente_pct / 100)::bigint
       from public.cobranca_assinaturas a
       join public.cobranca_planos p on p.id = a.plano_id
      where a.organization_id = p_org),
    coalesce(sum(m.tokens) filter (where m.desconta), 0)::bigint,
    coalesce(sum(m.tokens) filter (where not m.desconta), 0)::bigint,
    (public.fn_franquia_de_tokens_do_plano(p_org) is null
      and public.fn_limite_do_plano(p_org, 'ia_usd_cents') is not null)
      or exists (select 1 from public.ai_budgets b where b.organization_id = p_org and b.enforcement_mode not in ('off', 'avisar'))
    from public.assistente_mensagens m
   where m.organization_id = p_org
     and m.created_at >= public.fn_inicio_do_ciclo_de_ia(p_org);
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
  v_linhas int;
  v_total int := 0;
begin
  -- LGPD: o TEXTO pode citar um cliente e some em 15 dias, o prazo de atender um
  -- pedido de apagar dados. A linha fica até o fim da conta de tokens, sem o texto.
  update public.assistente_mensagens m
     set conteudo = '{"tipo":"apagada"}'::jsonb, pedido_id = null
   where m.id in (select x.id from public.assistente_mensagens x
                   where x.created_at < now() - interval '15 days'
                     and x.conteudo ->> 'tipo' is distinct from 'apagada'
                   order by x.created_at limit v_limite);
  get diagnostics v_linhas = row_count;
  v_total := v_total + v_linhas;
  -- O pedido mandado ao time é uma demanda aberta, não conversa: fica 180 dias.
  delete from public.assistente_pedidos p
   where p.id in (select x.id from public.assistente_pedidos x
                   where x.created_at < now() - case when x.status in ('enviado', 'respondido') then interval '180 days' else interval '15 days' end
                   order by x.created_at limit v_limite);
  get diagnostics v_linhas = row_count;
  v_total := v_total + v_linhas;
  delete from public.assistente_mensagens m
   where m.id in (select x.id from public.assistente_mensagens x
                   where x.created_at < v_antes order by x.created_at limit v_limite);
  get diagnostics v_linhas = row_count;
  return v_total + v_linhas;
end;
$$;

revoke execute on function public.fn_tokens_que_contam(uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke execute on function public.fn_tokens_de_ia_do_ciclo(uuid) from public, anon, authenticated;
revoke execute on function public.fn_credito_em_tokens_disponivel(uuid) from public, anon, authenticated;
revoke execute on function public.fn_excedente_de_tokens_do_ciclo(uuid, integer) from public, anon, authenticated;
revoke execute on function public.fn_fatia_do_assistente(uuid) from public, anon, authenticated;
revoke execute on function public.fn_expurgar_conversa_do_assistente(int, int) from public, anon, authenticated;
grant execute on function public.fn_tokens_que_contam(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.fn_tokens_de_ia_do_ciclo(uuid) to service_role;
grant execute on function public.fn_credito_em_tokens_disponivel(uuid) to service_role;
grant execute on function public.fn_excedente_de_tokens_do_ciclo(uuid, integer) to service_role;
grant execute on function public.fn_fatia_do_assistente(uuid) to service_role;
grant execute on function public.fn_expurgar_conversa_do_assistente(int, int) to service_role;

notify pgrst, 'reload schema';
