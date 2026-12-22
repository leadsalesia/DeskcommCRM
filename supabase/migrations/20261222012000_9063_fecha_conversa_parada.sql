-- manifest: PC-097 — a conversa parada fecha sozinha depois de N dias sem mensagem (20 de fábrica, chave por organização, desligada). `fn_conversas_paradas` diz quais podem fechar e `fn_fechar_conversas_paradas` fecha pelo caminho do botão Fechar (`fn_service_status`), sob a trava do atendimento. Nenhuma tabela ou coluna nova; nada é apagado
-- 9063: a conversa parada fecha sozinha (PC-097).
--
-- ─── O que fecha ────────────────────────────────────────────────────────────
--
-- A conversa individual, ainda aberta, sem NENHUMA mensagem há `p_dias` dias, em
-- que a última palavra foi nossa. Fechar é o mesmo do botão Fechar: ela sai da
-- Fila, de Minhas e do Automático, continua em Fechadas com o histórico inteiro,
-- e reabre sozinha quando o cliente escreve (`fn_service_inbound`).
--
-- ─── O que NUNCA fecha, e por quê ───────────────────────────────────────────
--
--   1. O cliente falou por último: é alguém sem resposta, e fechar esconderia
--      justamente o atendimento que ficou devendo. A saudação ou ausência
--      automática do WhatsApp do escritório NÃO é resposta: chega como fala do
--      celular, e é pulada pelo texto (`p_automaticos`).
--   2. A conversa passou para a equipe e nenhuma pessoa falou por último (a
--      última palavra foi da IA dizendo que a equipe chama): idem.
--   3. Caso humano aberto, esperando a equipe ou o cliente, e tarefa em aberto do
--      contato ou do negócio dele.
--   4. Follow-up vivo, inclusive pausado: fechar muda a `service_revision`, e o
--      motor cancela a inscrição ("atendimento encerrado"). Uma régua de dois
--      meses morreria no vigésimo dia.
--   5. Compromisso futuro ou dos últimos `p_dias` dias, mensagem agendada, retorno
--      marcado ou lembrete ("Lembrar") ainda por vencer: há um próximo passo.
--   6. Aviso do Jev que ninguém tratou (pediu uma pessoa, pediu para parar de
--      receber): fechar o resolveria sozinho (`fn_fechar_avisos_do_jev_da_conversa`).
--   7. Conversa que alguém reabriu, assumiu ou recomeçou dentro do prazo: a data
--      da última mensagem continua velha, mas há gente em cima dela. Sem isto o
--      botão Reabrir não seguraria — a rodada seguinte fecharia de novo.
--   8. Última fala do celular com mais de 90 dias: a lista das automáticas só
--      olha 90 dias, e não dá para saber se foi uma pessoa. Fica aberta.
--   9. Grupo.
--
-- ─── Os textos automáticos vêm de fora ──────────────────────────────────────
--
-- `p_automaticos` é a lista que o painel "Esperando a equipe" e o aviso "Ninguém
-- respondeu" já usam (`lerTextosAutomaticos`, lib/messaging/textos-automaticos.ts):
-- a conta é cara (varre 90 dias de saídas), e a régua dos 80% mora lá. Aqui ela só
-- entra pronta, uma vez por rodada — uma régua, e não duas que divergem.
--
-- Só o servidor executa (service_role): a organização vem por argumento, e quem a
-- escolhe é o cron ou a rota de configuração, depois de conferir a sessão.
create or replace function public.fn_conversas_paradas(
  p_org uuid,
  p_dias integer,
  p_automaticos text[],
  p_conversa uuid default null
) returns table (conversation_id uuid, contact_id uuid)
language sql stable set search_path = public, pg_temp
as $$
  select c.id, c.contact_id
    from public.conversations c
    -- A última fala de verdade: reação não é fala, e envio que falhou não chegou.
    join lateral (
      select m.direction, m.sent_via, coalesce(m.sent_at, m.created_at) as quando
        from public.messages m
       where m.conversation_id = c.id
         and m.organization_id = p_org
         and m.type <> 'reaction'
         and m.status is distinct from 'failed'
         -- A mesma normalização de `fn_textos_automaticos_do_celular` (9024).
         -- Mais os espaços especiais, que o `\s` do JavaScript troca e o do Postgres
         -- não: sem isso, "Olá,[espaço fixo]recebemos" escaparia da lista.
         and not (
           m.direction = 'outbound'
           and m.sent_via = 'external_device'
           and lower(btrim(regexp_replace(
                 translate(coalesce(m.body, ''), chr(160) || chr(8199) || chr(8239) || chr(65279), '    '),
                 '\s+', ' ', 'g'))) = any (p_automaticos))
       order by m.sent_at desc nulls last, m.created_at desc
       limit 1
    ) ultima on true
   where p_dias >= 1
     -- Sem a lista não dá para saber quem respondeu: não fecha ninguém.
     and p_automaticos is not null
     and c.organization_id = p_org
     and (p_conversa is null or c.id = p_conversa)
     and c.status in ('open', 'pending', 'claimed', 'ai_handling')
     and not c.is_group
     and coalesce(c.last_message_at, c.created_at) < now() - make_interval(days => p_dias)
     -- Reabrir carimba `service_started_at`; assumir, `assigned_at`.
     and greatest(c.service_started_at, c.assigned_at, c.created_at) < now() - make_interval(days => p_dias)
     -- `last_message_at` é o resumo; quem manda é a mensagem gravada. Uma que
     -- acabou de entrar aparece aqui antes de o resumo andar.
     and not exists (
       select 1 from public.messages m
        where m.conversation_id = c.id
          and m.organization_id = p_org
          and greatest(m.sent_at, m.created_at) >= now() - make_interval(days => p_dias))
     and ultima.direction = 'outbound'
     and (ultima.sent_via <> 'external_device' or ultima.quando >= now() - interval '90 days')
     and (
       ultima.sent_via in ('user', 'crm', 'external_device')
       or not (
         c.assigned_to_user_id is not null
         or c.last_handoff_at is not null
         or c.contato_trava_humano is true
         or coalesce(c.bot_silenced_until > now(), false)))
     and coalesce(c.snooze_until <= now(), true)
     and not exists (
       select 1 from public.agent_cases k
        where k.organization_id = p_org and k.conversation_id = c.id
          and k.status in ('awaiting_human', 'awaiting_lead'))
     -- Duas perguntas, e não um `or`: com muitas tarefas abertas o `or` relia todas
     -- para cada conversa (3,4 s contra 0,45 s, medido na revisão).
     and not exists (
       select 1 from public.crm_tasks t
        where t.organization_id = p_org and t.contact_id = c.contact_id
          and t.status in ('pending', 'in_progress'))
     and not exists (
       select 1 from public.crm_leads l
         join public.crm_tasks t on t.lead_id = l.id and t.organization_id = p_org
        where l.organization_id = p_org and l.contact_id = c.contact_id
          and t.status in ('pending', 'in_progress'))
     and not exists (
       select 1 from public.agent_inbox_items i
        where i.organization_id = p_org and i.ref_kind = 'conversation' and i.ref_id = c.id
          and i.kind in ('jev_pedido_de_humano', 'jev_parar_de_receber') and i.status <> 'resolved')
     and not exists (
       select 1 from public.followup_enrollments e
        where e.organization_id = p_org and e.contact_id = c.contact_id
          and e.status not in ('completed', 'cancelled', 'dead'))
     and not exists (
       select 1 from public.calendar_appointments a
        where a.organization_id = p_org and a.contact_id = c.contact_id
          and a.status <> 'cancelled'
          and a.starts_at > now() - make_interval(days => p_dias))
     and not exists (
       select 1 from public.scheduled_messages s
        where s.organization_id = p_org and s.conversation_id = c.id
          and s.status in ('scheduled', 'sending'))
     and not exists (
       select 1 from public.cron_jobs j
        where j.organization_id = p_org and j.contact_id = c.contact_id and j.enabled);
$$;

revoke all on function public.fn_conversas_paradas(uuid, integer, text[], uuid) from public, anon, authenticated;
grant execute on function public.fn_conversas_paradas(uuid, integer, text[], uuid) to service_role;

comment on function public.fn_conversas_paradas(uuid, integer, text[], uuid) is
  'Migration 9063 (PC-097): as conversas individuais abertas sem mensagem há p_dias dias que podem fechar sozinhas. Fora: cliente sem resposta (a saudação automática do celular, em p_automaticos, não é resposta), espera da equipe, caso humano, tarefa aberta, follow-up vivo, compromisso futuro ou recente, mensagem ou retorno agendado, lembrete por vencer, aviso do Jev sem tratar e grupo. Só service_role.';

-- Fecha até `p_limite`, das mais antigas para as mais novas, e devolve as que
-- fechou. Cada conversa é relida SOB A TRAVA DO ATENDIMENTO (`fn_service_lock`, a
-- mesma que o INSERT da mensagem do cliente toma): sem isso, uma mensagem que
-- chegasse entre a escolha e o fechamento ficaria numa conversa fechada depois
-- dela, e ninguém a veria. Uma que falhe não derruba as outras.
--
-- O encerramento é datado da ÚLTIMA MENSAGEM, e não de agora. `fn_service_inbound`
-- só reabre com mensagem escrita depois de `service_closed_at`, e a hora da
-- mensagem é a do WhatsApp: uma que o cliente escreveu antes desta rodada e que o
-- canal só entregou depois (ele segura as recebidas enquanto está fora do ar) não
-- reabriria a conversa, e ninguém a veria. O atendimento, aliás, acabou mesmo lá.
--
-- A auditoria é gravada AQUI, na mesma transação: é por ela que se acha o que a
-- rotina fechou. Guarda o estado e o responsável de antes, que a reabertura solta.
create or replace function public.fn_fechar_conversas_paradas(
  p_org uuid,
  p_dias integer,
  p_automaticos text[],
  p_limite integer default 100,
  p_request_id text default null
) returns table (conversation_id uuid)
language plpgsql set search_path = public, pg_temp
as $$
declare
  v record;
begin
  for v in
    select p.conversation_id as id, p.contact_id as contato,
           c.status as status_de_antes, c.assigned_to_user_id as dono_de_antes
      from public.fn_conversas_paradas(p_org, p_dias, p_automaticos) p
      join public.conversations c on c.id = p.conversation_id
     order by c.last_message_at nulls first, c.id
     limit greatest(p_limite, 0)
  loop
    begin
      perform public.fn_service_lock(p_org, v.contato);
      if exists (select 1 from public.fn_conversas_paradas(p_org, p_dias, p_automaticos, v.id)) then
        perform public.fn_service_status(p_org, v.id, 'closed');
        update public.conversations c
           set service_closed_at = coalesce(c.last_message_at, c.created_at)
         where c.id = v.id and c.organization_id = p_org;
        insert into public.api_audit_log
          (organization_id, action, resource_type, resource_id, request_id, bypassed_rls, metadata)
        values (p_org, 'conversation.closed_by_inactivity', 'conversation', v.id, p_request_id, true,
                jsonb_build_object('dias', p_dias, 'status_de_antes', v.status_de_antes,
                                   'responsavel_de_antes', v.dono_de_antes));
        conversation_id := v.id;
        return next;
      end if;
    exception when others then
      raise warning 'fn_fechar_conversas_paradas: % (conversa %)', sqlerrm, v.id;
    end;
  end loop;
end;
$$;

revoke all on function public.fn_fechar_conversas_paradas(uuid, integer, text[], integer, text) from public, anon, authenticated;
grant execute on function public.fn_fechar_conversas_paradas(uuid, integer, text[], integer, text) to service_role;

comment on function public.fn_fechar_conversas_paradas(uuid, integer, text[], integer, text) is
  'Migration 9063 (PC-097): fecha as conversas paradas da organização pelo caminho do botão Fechar (fn_service_status), relendo cada uma sob a trava do atendimento, com o encerramento datado da última mensagem e uma linha de auditoria por conversa. Devolve as que fechou. Só service_role.';

notify pgrst, 'reload schema';
