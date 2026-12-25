-- manifest: **Plano em tokens pode não travar a IA, e pacote pode ser de um plano só.** `cobranca_planos.ia_para_no_limite` (padrão verdadeiro, o comportamento de antes): falso, a IA segue atendendo quando a franquia em tokens acaba. `cobranca_pacotes_credito_ia.plano_id` (nulo = todo plano sem pacote próprio). `fn_ia_para_no_limite` é lida pelos dois caminhos da IA e `fn_excedente_de_tokens_do_ciclo` diz quanto passou da franquia no ciclo atual ou nos anteriores; as duas são só do servidor. Idempotente; apêndice igual no `baseline.sql`.
-- 9067: franquia em tokens sem travar a IA e pacote por plano.

-- Verdadeiro é o de hoje: acabou a franquia (e o crédito), a IA para. Falso: a IA
-- continua atendendo e o que passar da franquia aparece como excedente. Só vale
-- para plano com franquia em TOKENS; o teto em dólar não muda.
alter table public.cobranca_planos
  add column if not exists ia_para_no_limite boolean not null default true;

-- Pacote de um plano: quem está nele vê só os pacotes dele. Nulo é o de hoje: o
-- pacote vale para todo plano que não tem pacote próprio. Plano com pacote não se
-- apaga (o pacote viraria de todos, com o preço de um): arquiva-se.
alter table public.cobranca_pacotes_credito_ia
  add column if not exists plano_id uuid references public.cobranca_planos(id) on delete restrict;
create index if not exists idx_pacotes_credito_ia_plano
  on public.cobranca_pacotes_credito_ia (plano_id) where plano_id is not null;

create or replace function public.fn_ia_para_no_limite(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select coalesce(
    (select p.ia_para_no_limite or p.franquia_tokens is null
       from public.cobranca_assinaturas a
       join public.cobranca_planos p on p.id = a.plano_id
      where a.organization_id = p_org),
    true);
$$;

-- Quanto passou da franquia e do crédito em tokens num ciclo: 0 é o atual, 1 o
-- anterior. É a mesma conta de `fn_credito_em_tokens_disponivel` (o excesso come
-- primeiro o crédito que vence no ciclo, depois o comprado nele), parada no ciclo
-- pedido. Nulo quando o plano não é em tokens.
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
    select coalesce(sum(coalesce(l.input_tokens, 0) + coalesce(l.output_tokens, 0)), 0) into v_usados
      from public.llm_calls l
     where l.organization_id = p_org and l.created_at >= v_ini and l.created_at < v_fim;
    v_excesso := greatest(0, v_usados - v_franquia);
    if v_k = v_alvo then
      return greatest(0, v_excesso - v_sobra - v_novos);
    end if;
    v_sobra := greatest(0, v_novos - greatest(0, v_excesso - v_sobra));
    v_k := v_k - 1;
  end loop;
end;
$$;

revoke execute on function public.fn_ia_para_no_limite(uuid) from public, anon, authenticated;
revoke execute on function public.fn_excedente_de_tokens_do_ciclo(uuid, integer) from public, anon, authenticated;
grant execute on function public.fn_ia_para_no_limite(uuid) to service_role;
grant execute on function public.fn_excedente_de_tokens_do_ciclo(uuid, integer) to service_role;

notify pgrst, 'reload schema';
