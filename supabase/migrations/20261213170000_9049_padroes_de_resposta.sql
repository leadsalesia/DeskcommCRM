-- manifest: PC-073 — resposta por padrão no modelo menor: `ai_padroes_de_resposta` guarda, por organização, as situações de atendimento que se repetem com o jeito de responder aprovado (código, quando vale, quando não vale, 1 a 3 exemplos sem dado de cliente, ferramentas permitidas, versão e estado rascunho/observação/liberado/suspenso); `llm_calls.situacao_do_padrao` registra o caminho de cada chamada. Só do servidor (RLS sem policy, sem grant a anon/authenticated, sem DELETE nem para o service_role)
-- 9049: padrões de resposta no modelo menor (PC-073, parte 1).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- Com a chave `organizations.settings.padroes_no_modelo_menor` ligada (nasce
-- DESLIGADA), o turno do agente lê os padrões LIBERADOS da organização, pergunta
-- a um modelo econômico se a mensagem do cliente cai num deles e, se cair, quem
-- responde é o modelo escolhido para o ponto `agent_turn_padrao` no painel de
-- provedores — com as mesmas instruções do agente e os exemplos do padrão. Tudo
-- o que não é padrão segue no modelo do agente, como sempre. Ver
-- `lib/agent-engine/agent/padroes-do-turno.ts`.
--
--   * `codigo` é o que a leitura da situação devolve (P1, H3): único por
--     organização, maiúsculas, sem espaço;
--   * `exemplos` é um array de 1 a 3 `{cliente, resposta}` escritos por quem
--     aprova o padrão — nunca cópia de conversa (LGPD: o texto do cliente fica
--     na conversa, onde a anonimização o alcança);
--   * `ferramentas`: o que o modelo menor pode usar além de responder. Lista
--     fechada (nota do lead); proposta, contrato, passagem, etapa e agenda nunca
--     são de padrão. Par com `FERRAMENTAS_PERMITIDAS_EM_PADRAO`;
--   * `agent_id` nulo = vale para todos os agentes da organização;
--   * `estado`: rascunho | observacao | liberado | suspenso. Só `liberado`
--     responde ao cliente. Par com `ESTADOS_DO_PADRAO`
--     (`lib/ai/padroes-de-resposta/vocabulario.ts`);
--   * `versao` sobe a cada mudança de texto, e mudar o texto de um padrão
--     liberado o devolve a rascunho (a rota faz isso): o que foi aprovado é o
--     texto, não o código.
--
-- `llm_calls.situacao_do_padrao`: `padrao:<código>`, `subiu:<código>`,
-- `amostra:<código>` ou `fora_do_padrao`; nulo quando a chave está desligada ou
-- a mensagem nem chegou à leitura. É o que permite comparar custo e qualidade de
-- cada padrão com a amostra que ficou no modelo do agente.
--
-- Só do servidor: RLS ligada sem policy, sem grant a anon/authenticated (molde
-- de `ai_ajustes_pela_conversa`, 9048). A tela lê e grava pela rota, com a
-- organização da sessão. Sem DELETE nem para o service_role: padrão se suspende,
-- não se apaga. Sem dado migrado. Número 9049, faixa do fork. Idempotente;
-- apêndice igual no fim do `baseline.sql` (tabela, coluna, índices e gatilho;
-- nenhuma função).

create table if not exists public.ai_padroes_de_resposta (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  -- Nulo = vale para TODOS os agentes da organização.
  agent_id         uuid references public.ai_agents(id) on delete cascade,
  codigo           text not null check (codigo ~ '^[A-Z][A-Z0-9_]{0,23}$'),
  nome             text not null check (char_length(btrim(nome)) between 1 and 80),
  quando_vale      text not null check (char_length(btrim(quando_vale)) between 1 and 600),
  quando_nao_vale  text not null check (char_length(btrim(quando_nao_vale)) between 1 and 600),
  exemplos         jsonb not null check (
                     jsonb_typeof(exemplos) = 'array'
                     and jsonb_array_length(exemplos) between 1 and 3
                   ),
  ferramentas      text[] not null default '{}'::text[]
                     check (ferramentas <@ array['get_lead_note', 'save_lead_note']::text[]),
  versao           integer not null default 1 check (versao > 0),
  estado           text not null default 'rascunho'
                     check (estado in ('rascunho', 'observacao', 'liberado', 'suspenso')),
  created_by       uuid,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint ai_padroes_de_resposta_codigo_unico unique (organization_id, codigo)
);

comment on table public.ai_padroes_de_resposta is
  'PC-073 (migration 9049): situações de atendimento que se repetem, com o jeito de responder aprovado. Com a chave settings.padroes_no_modelo_menor ligada, a mensagem que cai num padrão liberado é respondida pelo modelo do ponto agent_turn_padrao. Texto escrito por quem aprova, sem dado de cliente. Só o servidor: RLS sem policy.';

-- A leitura do turno: os liberados da organização.
create index if not exists ai_padroes_de_resposta_do_turno
  on public.ai_padroes_de_resposta (organization_id, estado, codigo);
create index if not exists ai_padroes_de_resposta_do_agente
  on public.ai_padroes_de_resposta (agent_id);

alter table public.ai_padroes_de_resposta enable row level security;
revoke all on public.ai_padroes_de_resposta from public, anon, authenticated;
-- Sem DELETE de propósito: padrão se suspende, não se apaga (o histórico explica
-- por que uma resposta antiga saiu do jeito que saiu).
revoke all on public.ai_padroes_de_resposta from service_role;
grant select, insert, update on public.ai_padroes_de_resposta to service_role;

drop trigger if exists trg_ai_padroes_de_resposta_touch on public.ai_padroes_de_resposta;
create trigger trg_ai_padroes_de_resposta_touch
  before update on public.ai_padroes_de_resposta
  for each row execute function public.fn_touch_updated_at();

-- O caminho de cada chamada do turno (padrão, subida, amostra, fora do padrão).
alter table public.llm_calls add column if not exists situacao_do_padrao text;
comment on column public.llm_calls.situacao_do_padrao is
  'PC-073: padrao:<código> (o modelo menor respondeu), subiu:<código> (devolveu a vez ao modelo do agente), amostra:<código> (conversa da amostra, modelo do agente sem exemplos) ou fora_do_padrao. Nulo = chave desligada ou mensagem que não chegou à leitura.';
