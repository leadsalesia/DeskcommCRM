-- manifest: PC-069 — ajustar a IA pela conversa: `ai_ajustes_pela_conversa` guarda o "não faça / faça" que o administrador escreve a partir de uma mensagem da IA no Inbox, por agente ou para todos os agentes da organização; os ativos entram no prompt a cada turno, com a chave da organização ligada. Só do servidor (RLS sem policy, sem grant a anon/authenticated, sem DELETE nem para o service_role)
-- 9048: ajustes da IA pela conversa (PC-069).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- O administrador lê uma resposta da IA no Inbox e quer corrigir o jeito dela:
-- abre o menu da mensagem, "Ajustar a IA", e escreve o que ela não deve fazer e
-- como deve fazer. O ajuste vale já na resposta seguinte.
--
-- Não é versão nova do prompt, de propósito: há agente no limite de tamanho do
-- prompt, cada ajuste criaria uma versão, e desfazer um ajuste desfaria a versão
-- inteira. É uma camada à parte, lida a cada turno como a memória da organização
-- (`lib/agent-engine/agent/ajustes-pela-conversa.ts`), e desligar um ajuste é um
-- clique. Quando os ajustes viram texto de uma versão do agente, ficam aqui como
-- `incorporado`, fora do prompt.
--
--   * `agent_id` nulo = vale para todos os agentes da organização;
--   * `conversation_id` e `message_id` são ponteiros para a origem, nunca cópia
--     do texto da conversa (LGPD: o texto do cliente fica onde a anonimização o
--     alcança); `on delete set null` — o ajuste sobrevive à conversa;
--   * `nao_faca` e `faca` são escritos pelo administrador; a rota tira o nome do
--     contato e número longo antes de gravar;
--   * `estado`: ativo | desligado | incorporado. Par com `ESTADOS_DO_AJUSTE`
--     (`lib/ai/ajustes-pela-conversa/vocabulario.ts`).
--
-- A chave mora em `organizations.settings.ajuste_pela_conversa`, desligada de
-- fábrica: sem ela o turno não lê ajuste nenhum e o prompt é o de antes.
--
-- Só do servidor: RLS ligada sem policy, sem grant a anon/authenticated (molde
-- de `enquetes_votos`, 9041). A tela lê e grava pela rota, com a organização da
-- sessão. Sem DELETE nem para o service_role: ajuste se desliga, não se apaga.
-- Sem dado migrado. Número 9048, faixa do fork. Idempotente; apêndice igual no
-- fim do `baseline.sql` (só tabela, índice e gatilho; nenhuma função).

create table if not exists public.ai_ajustes_pela_conversa (
  id                     uuid primary key default gen_random_uuid(),
  organization_id        uuid not null references public.organizations(id) on delete cascade,
  -- Nulo = vale para TODOS os agentes da organização.
  agent_id               uuid references public.ai_agents(id) on delete cascade,
  -- De onde o ajuste nasceu. Ponteiro, nunca cópia: o texto da conversa fica na
  -- conversa. Apagada a conversa ou a mensagem, o ajuste segue valendo.
  conversation_id        uuid references public.conversations(id) on delete set null,
  message_id             uuid references public.messages(id) on delete set null,
  nao_faca               text check (nao_faca is null or char_length(btrim(nao_faca)) between 1 and 200),
  faca                   text not null check (char_length(btrim(faca)) between 1 and 300),
  estado                 text not null default 'ativo' check (estado in ('ativo', 'desligado', 'incorporado')),
  -- Número da versão do agente que passou a trazer o ajuste no próprio texto.
  incorporado_na_versao  integer check (incorporado_na_versao is null or incorporado_na_versao > 0),
  created_by             uuid,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

comment on table public.ai_ajustes_pela_conversa is
  'PC-069 (migration 9048): ajustes que o administrador faz clicando numa mensagem da IA no Inbox ("não faça / faça"). Os ativos entram no prompt do agente (agent_id) ou de todos os agentes da organização (agent_id nulo) a cada turno, com a chave settings.ajuste_pela_conversa ligada. Texto escrito pelo administrador, sem dado de cliente; conversa e mensagem são só ponteiros. Só o servidor: RLS sem policy.';

-- A leitura do turno: os ativos da organização, na ordem em que nasceram.
create index if not exists ai_ajustes_pela_conversa_do_turno
  on public.ai_ajustes_pela_conversa (organization_id, estado, created_at, id);
-- A leitura do Inbox: quais mensagens desta conversa já receberam ajuste.
create index if not exists ai_ajustes_pela_conversa_da_conversa
  on public.ai_ajustes_pela_conversa (conversation_id);
create index if not exists ai_ajustes_pela_conversa_da_mensagem
  on public.ai_ajustes_pela_conversa (message_id);
create index if not exists ai_ajustes_pela_conversa_do_agente
  on public.ai_ajustes_pela_conversa (agent_id);

alter table public.ai_ajustes_pela_conversa enable row level security;
revoke all on public.ai_ajustes_pela_conversa from public, anon, authenticated;
-- Sem DELETE de propósito: ajuste não se apaga, se desliga (o histórico de o que
-- a IA já foi mandada fazer é o que explica uma resposta antiga).
revoke all on public.ai_ajustes_pela_conversa from service_role;
grant select, insert, update on public.ai_ajustes_pela_conversa to service_role;

drop trigger if exists trg_ai_ajustes_pela_conversa_touch on public.ai_ajustes_pela_conversa;
create trigger trg_ai_ajustes_pela_conversa_touch
  before update on public.ai_ajustes_pela_conversa
  for each row execute function public.fn_touch_updated_at();
