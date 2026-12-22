-- manifest: PC-097 — a conversa parada fecha sozinha depois de N dias sem mensagem (20 de fábrica, chave por organização, desligada). `fn_conversas_paradas` diz quais podem fechar e `fn_fechar_conversas_paradas` fecha pelo caminho do botão Fechar (`fn_service_status`), sob a trava do atendimento. Nenhuma tabela ou coluna nova; nada é apagado
-- 9061: a conversa parada fecha sozinha (PC-097).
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
--      justamente o atendimento que ficou devendo.
--   2. A conversa passou para a equipe e nenhuma pessoa falou por último (a
--      última palavra foi da IA dizendo que a equipe chama): idem.
--   3. Caso humano aberto (`agent_cases.awaiting_human`).
--   4. Follow-up vivo, inclusive pausado: fechar muda a `service_revision`, e o
--      motor cancela a inscrição ("atendimento encerrado"). Uma régua de dois
--      meses morreria no vigésimo dia.
--   5. Compromisso futuro, mensagem agendada, retorno marcado ou lembrete
--      ("Lembrar") ainda por vencer: há um próximo passo combinado.
--   6. Grupo.
--
-- Só o servidor executa (service_role): a organização vem por argumento, e quem a
-- escolhe é o cron ou a rota de configuração, depois de conferir a sessão.
create or replace function public.fn_conversas_paradas(
  p_org uuid,
  p_dias integer,
  p_conversa uuid default null
) returns table (conversation_id uuid, contact_id uuid)
language sql stable set search_path = public, pg_temp
as $$
  select c.id, c.contact_id
    from public.conversations c
    -- A última fala de verdade: reação não é fala, e envio que falhou não chegou.
    join lateral (
      select m.direction, m.sent_via
        from public.messages m
       where m.conversation_id = c.id
         and m.organization_id = p_org
         and m.type <> 'reaction'
         and m.status is distinct from 'failed'
       order by m.sent_at desc nulls last, m.created_at desc
       limit 1
    ) ultima on true
   where p_dias >= 1
     and c.organization_id = p_org
     and (p_conversa is null or c.id = p_conversa)
     and c.status in ('open', 'pending', 'claimed', 'ai_handling')
     and not c.is_group
     and coalesce(c.last_message_at, c.created_at) < now() - make_interval(days => p_dias)
     -- `last_message_at` é o resumo; quem manda é a mensagem gravada. Uma que
     -- acabou de entrar aparece aqui antes de o resumo andar.
     and not exists (
       select 1 from public.messages m
        where m.conversation_id = c.id
          and m.organization_id = p_org
          and greatest(m.sent_at, m.created_at) >= now() - make_interval(days => p_dias))
     and ultima.direction = 'outbound'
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
        where k.organization_id = p_org and k.conversation_id = c.id and k.status = 'awaiting_human')
     and not exists (
       select 1 from public.followup_enrollments e
        where e.organization_id = p_org and e.contact_id = c.contact_id
          and e.status not in ('completed', 'cancelled', 'dead'))
     and not exists (
       select 1 from public.calendar_appointments a
        where a.organization_id = p_org and a.contact_id = c.contact_id
          and a.status <> 'cancelled' and a.starts_at > now())
     and not exists (
       select 1 from public.scheduled_messages s
        where s.organization_id = p_org and s.conversation_id = c.id
          and s.status in ('scheduled', 'sending'))
     and not exists (
       select 1 from public.cron_jobs j
        where j.organization_id = p_org and j.contact_id = c.contact_id and j.enabled);
$$;

revoke all on function public.fn_conversas_paradas(uuid, integer, uuid) from public, anon, authenticated;
grant execute on function public.fn_conversas_paradas(uuid, integer, uuid) to service_role;

comment on function public.fn_conversas_paradas(uuid, integer, uuid) is
  'Migration 9061 (PC-097): as conversas individuais abertas sem mensagem há p_dias dias que podem fechar sozinhas. Fora: cliente sem resposta, espera da equipe, caso humano, follow-up vivo, compromisso futuro, mensagem ou retorno agendado, lembrete por vencer e grupo. Só service_role.';

-- Fecha até `p_limite`, das mais antigas para as mais novas, e devolve as que
-- fechou. Cada conversa é relida SOB A TRAVA DO ATENDIMENTO (`fn_service_lock`, a
-- mesma que o INSERT da mensagem do cliente toma): sem isso, uma mensagem que
-- chegasse entre a escolha e o fechamento ficaria numa conversa fechada depois
-- dela, e ninguém a veria. Uma que falhe não derruba as outras.
create or replace function public.fn_fechar_conversas_paradas(
  p_org uuid,
  p_dias integer,
  p_limite integer default 100
) returns table (conversation_id uuid)
language plpgsql set search_path = public, pg_temp
as $$
declare
  v record;
begin
  for v in
    select p.conversation_id as id, p.contact_id as contato
      from public.fn_conversas_paradas(p_org, p_dias) p
      join public.conversations c on c.id = p.conversation_id
     order by c.last_message_at nulls first, c.id
     limit greatest(p_limite, 0)
  loop
    begin
      perform public.fn_service_lock(p_org, v.contato);
      if exists (select 1 from public.fn_conversas_paradas(p_org, p_dias, v.id)) then
        perform public.fn_service_status(p_org, v.id, 'closed');
        conversation_id := v.id;
        return next;
      end if;
    exception when others then
      raise warning 'fn_fechar_conversas_paradas: % (conversa %)', sqlerrm, v.id;
    end;
  end loop;
end;
$$;

revoke all on function public.fn_fechar_conversas_paradas(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.fn_fechar_conversas_paradas(uuid, integer, integer) to service_role;

comment on function public.fn_fechar_conversas_paradas(uuid, integer, integer) is
  'Migration 9061 (PC-097): fecha as conversas paradas da organização pelo caminho do botão Fechar (fn_service_status), relendo cada uma sob a trava do atendimento. Devolve as que fechou. Só service_role.';

notify pgrst, 'reload schema';
