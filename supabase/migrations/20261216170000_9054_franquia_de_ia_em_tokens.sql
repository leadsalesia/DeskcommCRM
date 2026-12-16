-- manifest: Franquia de IA em TOKENS por ciclo de pagamento: plano com franquia_tokens passa a bloquear pela soma de tokens (entrada + saída de llm_calls) desde o início do período pago, com pacotes e créditos em tokens; plano sem franquia segue em dólar por mês, como antes.
--
-- Por quê: o dono da instalação revende a IA. Mostrar ao cliente o uso em
-- dinheiro expõe o custo; em tokens, o cliente vê o que consome e o dono põe o
-- preço do pacote. E a contagem do plano tem de virar no dia do PAGAMENTO, não
-- no dia 1º: quem paga no dia 4 recebe a franquia inteira a partir do dia 4.
--
-- O que é inerte: as três colunas nascem nulas. Plano sem `franquia_tokens`
-- (todos, até o dono preencher) continua pela régua de antes — teto em dólar,
-- mês do calendário (`fn_gasto_de_ia_do_mes` + `fn_credito_de_ia_disponivel`).
-- Preencher a franquia num plano é o que liga a régua em tokens para quem o
-- assina.
--
-- Token = `input_tokens + output_tokens` de `llm_calls`. A entrada já inclui o
-- cache lido e gravado (`cache_read_ratio = cache_read_tokens / input_tokens`,
-- lib/agent-engine/obs/metrics.ts), então somar o cache contaria duas vezes.
--
-- O ciclo (`fn_inicio_do_ciclo_de_ia`): com o período pago em curso
-- (`periodo_pago_desde <= now() < proximo_vencimento`), começa em
-- `periodo_pago_desde`. Pago ANTES do vencimento (`periodo_pago_desde` no
-- futuro), volta em meses inteiros até o ciclo em curso. Com o período vencido
-- ou sem vencimento, avança o início em meses inteiros até o ciclo atual (não
-- acumula meses sem pagar numa conta só; quem está em atraso é tratado pela
-- régua de cobrança). Sem assinatura ou sem período pago, vale o dia 1º do mês
-- — a régua de antes.
--
-- O crédito em tokens (`fn_credito_em_tokens_disponivel`) é a MESMA régua do
-- PC-051, trocando mês por ciclo e centavo por token: o crédito pago vale no
-- ciclo da compra e no seguinte; o consumo come primeiro a franquia, depois o
-- crédito mais antigo.

-- ─── 1 · as colunas ────────────────────────────────────────────────────────
alter table public.cobranca_planos
  add column if not exists franquia_tokens bigint;
alter table public.cobranca_pacotes_credito_ia
  add column if not exists tokens bigint;
alter table public.ia_creditos
  add column if not exists tokens bigint;

-- Pacote e crédito em tokens não têm valor em dólar: `ia_usd_cents` deixa de ser
-- obrigatório, e cada linha precisa de uma das duas unidades. A soma em dólar
-- (`fn_credito_de_ia_disponivel`) ignora o nulo.
alter table public.cobranca_pacotes_credito_ia alter column ia_usd_cents drop not null;
alter table public.ia_creditos alter column ia_usd_cents drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'cobranca_planos_franquia_tokens_positiva'
                    and conrelid = 'public.cobranca_planos'::regclass) then
    update public.cobranca_planos set franquia_tokens = null where franquia_tokens <= 0;
    alter table public.cobranca_planos
      add constraint cobranca_planos_franquia_tokens_positiva
      check (franquia_tokens is null or franquia_tokens > 0);
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'cobranca_pacotes_credito_ia_tokens_positivo'
                    and conrelid = 'public.cobranca_pacotes_credito_ia'::regclass) then
    update public.cobranca_pacotes_credito_ia set tokens = null where tokens <= 0;
    alter table public.cobranca_pacotes_credito_ia
      add constraint cobranca_pacotes_credito_ia_tokens_positivo
      check (tokens is null or tokens > 0);
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'ia_creditos_tokens_positivo'
                    and conrelid = 'public.ia_creditos'::regclass) then
    update public.ia_creditos set tokens = null where tokens <= 0;
    alter table public.ia_creditos
      add constraint ia_creditos_tokens_positivo
      check (tokens is null or tokens > 0);
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'cobranca_pacotes_credito_ia_uma_unidade'
                    and conrelid = 'public.cobranca_pacotes_credito_ia'::regclass) then
    alter table public.cobranca_pacotes_credito_ia
      add constraint cobranca_pacotes_credito_ia_uma_unidade
      check (ia_usd_cents is not null or tokens is not null);
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'ia_creditos_uma_unidade'
                    and conrelid = 'public.ia_creditos'::regclass) then
    alter table public.ia_creditos
      add constraint ia_creditos_uma_unidade
      check (ia_usd_cents is not null or tokens is not null);
  end if;
end $$;

comment on column public.cobranca_planos.franquia_tokens is
  'Franquia de IA do plano em TOKENS por ciclo de pagamento (entrada + saída de llm_calls). Nula = o plano segue em dólar por mês (teto_ia_usd_cents). Preenchida, o teto do plano passa a ser em tokens, contado desde fn_inicio_do_ciclo_de_ia.';
comment on column public.cobranca_pacotes_credito_ia.tokens is
  'Quantos tokens o pacote libera para planos em tokens (franquia_tokens). Nulo = pacote em dólar (ia_usd_cents), oferecido só a planos em dólar.';
comment on column public.ia_creditos.tokens is
  'Tokens que este crédito libera (cópia do pacote na compra). Nulo = crédito em dólar (ia_usd_cents).';

-- ─── 2 · o início do ciclo ─────────────────────────────────────────────────
create or replace function public.fn_inicio_do_ciclo_de_ia(p_org uuid)
returns timestamptz
  language plpgsql
  stable
  security invoker
  set search_path = public, pg_temp
as $fn$
declare
  v_desde timestamptz;
  v_ate   timestamptz;
  v_meses integer;
begin
  select a.periodo_pago_desde, a.proximo_vencimento
    into v_desde, v_ate
    from public.cobranca_assinaturas a
   where a.organization_id = p_org;

  if v_desde is null then
    return date_trunc('month', now());
  end if;
  -- Pagamento ANTECIPADO: o provedor grava como início o vencimento pago, que
  -- ainda não chegou. O ciclo em curso é o que termina nele: volta em meses
  -- inteiros até cair em <= now() (nunca o dia 1º do mês).
  if v_desde > now() then
    v_meses := 1;
    while v_desde - make_interval(months => v_meses) > now() and v_meses < 24 loop
      v_meses := v_meses + 1;
    end loop;
    return v_desde - make_interval(months => v_meses);
  end if;
  if v_ate is not null and now() < v_ate then
    return v_desde;
  end if;
  v_meses := (extract(year from age(now(), v_desde)) * 12 + extract(month from age(now(), v_desde)))::integer;
  return v_desde + make_interval(months => greatest(0, v_meses));
end;
$fn$;

comment on function public.fn_inicio_do_ciclo_de_ia(uuid) is
  'Início do ciclo de IA da organização: periodo_pago_desde enquanto o período pago corre; vencido, avança em meses inteiros até o ciclo atual; sem período pago, o dia 1º do mês. security invoker: recebe a organização por argumento.';

revoke execute on function public.fn_inicio_do_ciclo_de_ia(uuid) from public, anon, authenticated;
grant execute on function public.fn_inicio_do_ciclo_de_ia(uuid) to service_role;

-- ─── 3 · os tokens do ciclo ────────────────────────────────────────────────
create or replace function public.fn_tokens_de_ia_do_ciclo(p_org uuid)
returns bigint
  language sql
  stable
  security invoker
  set search_path = public, pg_temp
as $fn$
  select coalesce(sum(coalesce(l.input_tokens, 0) + coalesce(l.output_tokens, 0)), 0)::bigint
    from public.llm_calls l
   where l.organization_id = p_org
     and l.created_at >= public.fn_inicio_do_ciclo_de_ia(p_org);
$fn$;

comment on function public.fn_tokens_de_ia_do_ciclo(uuid) is
  'Tokens de IA da organização no ciclo atual (entrada + saída de llm_calls desde fn_inicio_do_ciclo_de_ia). A entrada já inclui o cache. security invoker.';

revoke execute on function public.fn_tokens_de_ia_do_ciclo(uuid) from public, anon, authenticated;
grant execute on function public.fn_tokens_de_ia_do_ciclo(uuid) to service_role;

-- ─── 4 · a franquia do plano ───────────────────────────────────────────────
create or replace function public.fn_franquia_de_tokens_do_plano(p_org uuid)
returns bigint
  language plpgsql
  stable
  security definer
  set search_path = ''
as $fn$
declare
  v_franquia bigint;
begin
  if not public.fn_cobranca_ligada() then
    return null;
  end if;
  select p.franquia_tokens
    into v_franquia
    from public.cobranca_assinaturas a
    join public.cobranca_planos p on p.id = a.plano_id
   where a.organization_id = p_org;
  return v_franquia;
end;
$fn$;

comment on function public.fn_franquia_de_tokens_do_plano(uuid) is
  'Franquia de IA em tokens do plano da organização; nula com a cobrança desligada, sem assinatura ou com o plano em dólar. A mesma régua de fn_limite_do_plano.';

revoke execute on function public.fn_franquia_de_tokens_do_plano(uuid) from public, anon, authenticated;
grant execute on function public.fn_franquia_de_tokens_do_plano(uuid) to service_role;

-- ─── 5 · o crédito em tokens que vale no ciclo ────────────────────────────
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

    select coalesce(sum(coalesce(l.input_tokens, 0) + coalesce(l.output_tokens, 0)), 0)
      into v_usados
      from public.llm_calls l
     where l.organization_id = p_org
       and l.created_at >= v_ini
       and l.created_at < v_fim;

    v_excesso := greatest(0, v_usados - v_franquia);
    -- O excesso come primeiro o que vence no fim deste ciclo (A); o resto, os
    -- comprados neste ciclo (B). O que sobra de B é o A do ciclo seguinte.
    v_sobra := greatest(0, v_novos - greatest(0, v_excesso - v_sobra));
    v_k := v_k - 1;
  end loop;
end;
$fn$;

comment on function public.fn_credito_em_tokens_disponivel(uuid) is
  'Crédito de IA em tokens que vale no ciclo atual, ANTES do consumo deste ciclo. O teto efetivo do plano em tokens é fn_franquia_de_tokens_do_plano + este valor. Vale no ciclo da compra e no seguinte; consumo: franquia, depois o crédito mais antigo. Plano em dólar = 0. security invoker.';

revoke execute on function public.fn_credito_em_tokens_disponivel(uuid) from public, anon, authenticated;
grant execute on function public.fn_credito_em_tokens_disponivel(uuid) to service_role;

notify pgrst, 'reload schema';
