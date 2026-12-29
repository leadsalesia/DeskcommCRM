-- manifest: PC-121 — filas, registros de envio, memória da IA e auditoria só aceitam escrita do servidor; o que a equipe grava pela sessão cobra o cargo da rota; mensagem, conversa, contato e canal ligados são do mesmo escritório.
-- ─── Escrita no banco pela mão certa ────────────────────────────────────────
--
-- Três regras, todas sobre quem GRAVA. A leitura de cada tabela não muda.
--
--   1. O que só o servidor grava (filas, registros de envio, memória da IA,
--      auditoria) deixa de aceitar escrita da sessão de quem está logado. As
--      rotas do CRM usam a service role nelas, e a service role não muda.
--   2. O que a equipe grava pela própria sessão passa a cobrar no banco o cargo
--      que a rota já cobra, e só os comandos que alguma rota usa.
--   3. Mensagem, conversa, contato e canal ligados entre si são do mesmo
--      escritório.
--
-- Só GRANT e policy restritiva: nenhuma policy existente é recriada.
do $$
declare
  r record;
begin
  -- 1. Só o servidor.
  for r in
    select t from unnest(array[
      'agent_inbox_items', 'ai_agent_runs', 'ai_invocations', 'ai_router_decisions',
      'api_audit_log', 'before_send_traces', 'channel_knobs', 'channel_session_health',
      'channel_session_warmup', 'crm_lead_risk_states', 'crm_lead_scores', 'cron_jobs',
      'demanda_conversas', 'demandas', 'disclosure_template_pointers',
      'disclosure_template_versions', 'flywheel_distiller_proposals',
      'flywheel_judge_verdicts', 'job_queue', 'judge_alignment_pool', 'lead_notes',
      'lead_state_transitions', 'llm_calls', 'meta_templates', 'metrics',
      'nuvemshop_products', 'org_memory_entries', 'org_memory_pointers',
      'org_memory_versions', 'outbound_copies', 'pacing_ledger', 'playbook_pointers',
      'playbook_versions', 'promise_table_pointers', 'promise_table_versions',
      'reentry_knob_pointers', 'reentry_knob_versions', 'reentry_template_pointers',
      'reentry_template_versions', 'send_ledger', 'skill_activations', 'skill_pointers',
      'skill_versions', 'storage_redaction_queue'
    ]) as t
    where to_regclass('public.' || t) is not null
  loop
    execute format('revoke insert, update, delete, truncate on table public.%I from anon, authenticated', r.t);
  end loop;

  -- 2. A equipe, com o cargo da rota. `sobra` é o que nenhuma rota faz pela sessão.
  for r in
    select * from (values
      ('contacts',                'agent',   null),
      ('messages',                'agent',   null),
      ('crm_lead_activities',     'agent',   'update, delete'),
      ('crm_lead_links',          'agent',   'update, delete'),
      ('contact_field_proposals', 'agent',   'insert, delete'),
      ('crm_lead_reactivations',  'agent',   'insert, delete'),
      ('knowledge_searches',      'agent',   'update, delete'),
      ('lead_checkpoints',        'agent',   'update, delete'),
      ('lead_state',              'agent',   'insert, delete'),
      ('orders',                  'admin',   'insert, update'),
      ('phone_numbers',           'manager', 'delete')
    ) as v(t, papel, sobra)
    where to_regclass('public.' || t) is not null
  loop
    if r.sobra is not null then
      execute format('revoke %s on table public.%I from anon, authenticated', r.sobra, r.t);
    end if;
    execute format('drop policy if exists escrita_exige_papel_insert on public.%I', r.t);
    execute format(
      'create policy escrita_exige_papel_insert on public.%I as restrictive for insert to authenticated '
      || 'with check (public.fn_role_at_least(organization_id, %L) or public.fn_is_platform_admin_full())', r.t, r.papel);
    execute format('drop policy if exists escrita_exige_papel_update on public.%I', r.t);
    execute format(
      'create policy escrita_exige_papel_update on public.%I as restrictive for update to authenticated '
      || 'using (public.fn_role_at_least(organization_id, %L) or public.fn_is_platform_admin_full()) '
      || 'with check (public.fn_role_at_least(organization_id, %L) or public.fn_is_platform_admin_full())', r.t, r.papel, r.papel);
    execute format('drop policy if exists escrita_exige_papel_delete on public.%I', r.t);
    execute format(
      'create policy escrita_exige_papel_delete on public.%I as restrictive for delete to authenticated '
      || 'using (public.fn_role_at_least(organization_id, %L) or public.fn_is_platform_admin_full())', r.t, r.papel);
  end loop;
end $$;

-- 3. Vínculos do mesmo escritório, na escrita pela sessão.
drop policy if exists vinculos_do_mesmo_escritorio_insert on public.messages;
create policy vinculos_do_mesmo_escritorio_insert on public.messages as restrictive for insert to authenticated
  with check (
    exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.organization_id = messages.organization_id)
    and (contact_id is null or exists (select 1 from public.contacts k where k.id = messages.contact_id and k.organization_id = messages.organization_id))
    and (channel_session_id is null or exists (select 1 from public.channel_sessions s where s.id = messages.channel_session_id and s.organization_id = messages.organization_id))
  );
drop policy if exists vinculos_do_mesmo_escritorio_update on public.messages;
create policy vinculos_do_mesmo_escritorio_update on public.messages as restrictive for update to authenticated
  using (true)
  with check (
    exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.organization_id = messages.organization_id)
    and (contact_id is null or exists (select 1 from public.contacts k where k.id = messages.contact_id and k.organization_id = messages.organization_id))
    and (channel_session_id is null or exists (select 1 from public.channel_sessions s where s.id = messages.channel_session_id and s.organization_id = messages.organization_id))
  );
drop policy if exists vinculos_do_mesmo_escritorio_insert on public.conversations;
create policy vinculos_do_mesmo_escritorio_insert on public.conversations as restrictive for insert to authenticated
  with check (
    (contact_id is null or exists (select 1 from public.contacts k where k.id = conversations.contact_id and k.organization_id = conversations.organization_id))
    and (channel_session_id is null or exists (select 1 from public.channel_sessions s where s.id = conversations.channel_session_id and s.organization_id = conversations.organization_id))
  );
drop policy if exists vinculos_do_mesmo_escritorio_update on public.conversations;
create policy vinculos_do_mesmo_escritorio_update on public.conversations as restrictive for update to authenticated
  using (true)
  with check (
    (contact_id is null or exists (select 1 from public.contacts k where k.id = conversations.contact_id and k.organization_id = conversations.organization_id))
    and (channel_session_id is null or exists (select 1 from public.channel_sessions s where s.id = conversations.channel_session_id and s.organization_id = conversations.organization_id))
  );

-- Exportação de dados do titular: a leitura do arquivo segue o cargo das rotas de LGPD.
drop policy if exists "tenant_read_lgpd_exports" on storage.objects;
create policy "tenant_read_lgpd_exports" on storage.objects for select
  using (
    bucket_id = 'lgpd-exports'
    and public.fn_role_at_least((split_part(name, '/', 1))::uuid, 'admin')
  );

-- As travas do suporte seguem os GRANTs: tabela que virou só do servidor perde as dela.
do $f$ begin perform public.fn_aplicar_travas_de_suporte(); end $f$;

notify pgrst, 'reload schema';
