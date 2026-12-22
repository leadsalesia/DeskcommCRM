-- manifest: PC-096 — o funil abre com poucos cards por etapa (15, chave por organização, desligada). `fn_funil_abertura` devolve numa ida ao banco os cards mais recentes de cada etapa (quem chegou ou respondeu por último), o total e a soma da etapa INTEIRA e os marcadores do funil. Só leitura: nenhuma tabela, coluna ou dado muda
-- 9062: o funil abre com poucos cards por etapa (PC-096).
--
-- ─── O defeito ──────────────────────────────────────────────────────────────
--
-- A rota do quadro lia TODOS os cards do funil (`select *`, sem limite) e, para
-- cada um, tarefas, nota, conversa e marcadores. O custo de abrir a tela
-- crescia com o total acumulado, e o PostgREST ainda corta em 1.000 linhas sem
-- avisar: passando disso, card some do quadro.
--
-- ─── O que esta função responde ─────────────────────────────────────────────
--
--   * `cards`: os N mais recentes de cada etapa (`p_por_etapa`; `p_mais` guarda o
--     limite de quem clicou em "ver mais"), mais os de `p_incluir` (o card
--     aberto no pop-up, ou o do link direto), que nunca podem sumir da tela por
--     terem saído dos N;
--   * `etapas`: total, posição do último card e soma por moeda da etapa INTEIRA,
--     para o cabeçalho continuar dizendo a verdade;
--   * `marcadores` e `tags_do_negocio`: as opções dos filtros, do funil inteiro.
--
-- ─── Quais são os N ─────────────────────────────────────────────────────────
--
-- Os mais RECENTES, e não os N primeiros por `position_in_stage`: quem chega
-- numa etapa entra no FIM dela (MAX + 1000), então os N primeiros esconderiam
-- justamente quem acabou de chegar. `recente_em` é o maior entre a chegada na
-- etapa e a última mensagem do CLIENTE — a régua da 9013 ("quem respondeu sobe,
-- os antigos vão para o final"), agora valendo também para quem chega. Mensagem
-- de grupo conta: o contato de grupo só tem a conversa dele, e o card dele (a
-- organização que põe grupo no funil) é o próprio grupo.
--
-- ─── Quem vê o quê ──────────────────────────────────────────────────────────
--
-- SECURITY DEFINER com a pergunta de acesso no corpo, como a 9031: quem vê a
-- organização inteira (`fn_dados_ve_a_org_inteira`) é perguntado UMA vez, e não
-- a cada linha; os demais passam pela MESMA régua das policies
-- (`fn_can_view_lead` e `fn_can_view_conversation`), linha por linha. Quem não é
-- da organização do funil recebe NULL.
create or replace function public.fn_funil_abertura(
  p_pipeline uuid,
  p_por_etapa integer,
  p_mais jsonb default '{}'::jsonb,
  p_incluir uuid[] default '{}'::uuid[]
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  -- A organização sai do FUNIL, nunca de um argumento: quem chama não escolhe de
  -- quem são os cards.
  v_org uuid;
  v_tudo boolean;
  v_saida jsonb;
begin
  select p.organization_id into v_org from public.crm_pipelines p where p.id = p_pipeline;
  if v_org is null or v_org not in (select public.fn_user_org_ids()) then
    return null;
  end if;
  v_tudo := public.fn_dados_ve_a_org_inteira(v_org);

  with visiveis as materialized (
    select l.id, l.stage_id, l.position_in_stage, l.value_cents, l.tags,
           coalesce(l.currency, 'BRL') as moeda,
           ct.tags as tags_do_contato,
           cv.tags as tags_da_conversa,
           greatest(l.created_at, l.stage_changed_at, cv.ultima_do_cliente) as recente_em
      from public.crm_leads l
      left join public.contacts ct
        on ct.id = l.contact_id and ct.organization_id = v_org
      left join lateral (
        select max(c.last_inbound_at) as ultima_do_cliente,
               array_agg(distinct m.tag) filter (where m.tag is not null) as tags
          from public.conversations c
          left join lateral unnest(c.tags) as m(tag) on true
         where c.organization_id = v_org
           and c.contact_id = l.contact_id
           and (v_tudo or public.fn_can_view_conversation(v_org, c.assigned_to_user_id))
      ) cv on true
     where l.organization_id = v_org
       and l.pipeline_id = p_pipeline
       and l.status <> 'archived'
       and coalesce(ct.is_personal, false) = false
       and (v_tudo or public.fn_can_view_lead(v_org, l.owner_user_id))
  ),
  na_ordem as (
    select v.*, row_number() over (partition by v.stage_id order by v.recente_em desc, v.id) as lugar
      from visiveis v
  ),
  escolhidos as (
    select o.id, o.recente_em
      from na_ordem o
     where o.lugar <= coalesce((p_mais ->> o.stage_id::text)::integer, p_por_etapa)
        or o.id = any (coalesce(p_incluir, '{}'::uuid[]))
  ),
  por_moeda as (
    select v.stage_id, v.moeda,
           sum(v.value_cents) as soma,
           count(v.value_cents) as com_valor,
           -- Arredonda por negócio, como a coluna fazia. Ganho vale 100 e perda
           -- vale 0 NA REGRA (`lib/leads/previsao.ts`); etapa sem calibração não
           -- tem ponderado (null), e não zero.
           sum(round(v.value_cents * (case when s.is_won then 100 when s.is_lost then 0 else s.win_probability end) / 100.0))
             as ponderado
      from visiveis v
      join public.crm_stages s on s.id = v.stage_id
     where v.value_cents is not null
     group by v.stage_id, v.moeda
  ),
  por_etapa as (
    select v.stage_id, count(*) as total, max(v.position_in_stage) as ultima_posicao
      from visiveis v
     group by v.stage_id
  )
  select jsonb_build_object(
    'cards', coalesce((
      select jsonb_agg(to_jsonb(l) || jsonb_build_object('recente_em', e.recente_em))
        from escolhidos e join public.crm_leads l on l.id = e.id), '[]'::jsonb),
    'etapas', coalesce((
      select jsonb_object_agg(p.stage_id, jsonb_build_object(
        'total', p.total,
        'ultima_posicao', p.ultima_posicao,
        'moedas', coalesce((
          select jsonb_agg(jsonb_build_object(
                   'moeda', m.moeda, 'soma', m.soma, 'com_valor', m.com_valor, 'ponderado', m.ponderado)
                   order by m.moeda)
            from por_moeda m where m.stage_id = p.stage_id), '[]'::jsonb)))
        from por_etapa p), '{}'::jsonb),
    'tags_do_negocio', coalesce((
      select jsonb_agg(distinct t.tag) from visiveis v, unnest(v.tags) as t(tag)), '[]'::jsonb),
    'marcadores', coalesce((
      select jsonb_agg(distinct t.tag)
        from visiveis v,
             unnest(coalesce(v.tags, '{}') || coalesce(v.tags_do_contato, '{}') || coalesce(v.tags_da_conversa, '{}')) as t(tag)
      ), '[]'::jsonb)
  ) into v_saida;

  return v_saida;
end;
$$;

revoke all on function public.fn_funil_abertura(uuid, integer, jsonb, uuid[]) from public, anon;
grant execute on function public.fn_funil_abertura(uuid, integer, jsonb, uuid[]) to authenticated, service_role;

comment on function public.fn_funil_abertura(uuid, integer, jsonb, uuid[]) is
  'Migration 9062 (PC-096): o que o funil precisa para ABRIR — os N cards mais recentes de cada etapa, o total e a soma da etapa inteira e os marcadores do funil. SECURITY DEFINER com a pergunta de acesso no corpo: quem não é da organização recebe NULL, e quem não vê a organização inteira passa por fn_can_view_lead/fn_can_view_conversation linha a linha.';

notify pgrst, 'reload schema';
