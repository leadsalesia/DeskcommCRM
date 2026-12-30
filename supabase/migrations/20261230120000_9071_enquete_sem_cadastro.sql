-- manifest: PC-124 — enquete que ninguém cadastrou também chama: `enquetes_vistas` (a enquete postada direto no WhatsApp num grupo da abordagem: pergunta, opções e, por opção, se a IA chama; guarda o PAPEL de quem postou, nunca quem). `abordagem_grupo_config` ganha `chama_sem_cadastro` (chave, desligada), `rechama_apos_dias` (voto novo chama de novo quem já passou pela sequência; vazio = nunca), `dialogos_rechamada`/`mensagens_rechamada` (a sequência própria dessa segunda chamada) e `recuperar_votos_desde` (pedido de reler votos guardados). `abordagens_de_grupo.enquete_vista_id` diz qual enquete trouxe a pessoa e `rechamada` diz qual das duas sequências ela recebe. Só do servidor (RLS sem policy)
-- 9071: enquete sem cadastro (PC-124).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- O voto numa enquete só chamava quando a opção estava cadastrada na tela
-- (PC-086). A enquete postada pelo celular, ou por outro administrador do grupo,
-- ficava de fora e quem votava nela não era chamado. Com a chave da organização:
--
--   * a enquete postada num grupo da lista vira uma linha de `enquetes_vistas`,
--     com uma decisão por opção (recusa nasce sem chamar), que a tela mostra e
--     deixa trocar. Só vale a do próprio número ou a de administrador do grupo;
--   * `recuperar_votos_desde` é o pedido de reler os votos que o arquivo de
--     webhooks ainda guarda: o cron da abordagem anda a data até acabar.
--
-- Nenhum dado de pessoa na tabela nova: nem quem postou, nem quem votou.
-- Chave desligada (o padrão) = nada é escrito e o voto segue só o cadastro.
-- Sem dado migrado. Número 9071, faixa do fork. Idempotente; apêndice igual no
-- fim do `baseline.sql`.

create table if not exists public.enquetes_vistas (
  id                  uuid primary key default gen_random_uuid(),
  organization_id     uuid not null references public.organizations(id) on delete cascade,
  channel_session_id  uuid references public.channel_sessions(id) on delete set null,
  group_chat_id       text not null check (group_chat_id ~ '^[0-9-]+@g\.us$'),
  -- O id da mensagem da enquete, só o pedaço dela (sem grupo e sem participante).
  mensagem_id         text not null check (mensagem_id ~ '^[A-Za-z0-9.-]{8,80}$'),
  pergunta            text check (pergunta is null or char_length(pergunta) <= 300),
  -- [{ "valor": "...", "chamar": true }], até 12. Vazia = o canal não abriu os votos.
  opcoes              jsonb not null default '[]'::jsonb
                      check (jsonb_typeof(opcoes) = 'array' and jsonb_array_length(opcoes) <= 12),
  autor               text not null default 'nao_confirmado'
                      check (autor in ('proprio', 'administrador', 'participante', 'nao_confirmado')),
  vista_em            timestamptz not null default now(),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint enquetes_vistas_uma_por_mensagem unique (organization_id, group_chat_id, mensagem_id)
);

comment on table public.enquetes_vistas is
  'PC-124 (migration 9071): enquete postada direto no WhatsApp num grupo da abordagem, reconhecida sem cadastro. Por opção, se a IA chama quem vota. Guarda o papel de quem postou (próprio número, administrador, participante), nunca a pessoa. Só o servidor: RLS sem policy.';

create index if not exists enquetes_vistas_recentes
  on public.enquetes_vistas (organization_id, vista_em desc);
create index if not exists enquetes_vistas_canal
  on public.enquetes_vistas (channel_session_id);

alter table public.enquetes_vistas enable row level security;
revoke all on public.enquetes_vistas from public, anon, authenticated;
revoke all on public.enquetes_vistas from service_role;
grant select, insert, update on public.enquetes_vistas to service_role;

drop trigger if exists trg_enquetes_vistas_touch on public.enquetes_vistas;
create trigger trg_enquetes_vistas_touch
  before update on public.enquetes_vistas
  for each row execute function public.fn_touch_updated_at();

alter table public.abordagem_grupo_config
  add column if not exists chama_sem_cadastro boolean not null default false,
  add column if not exists rechama_apos_dias smallint,
  -- A sequência de quem é chamado de novo, no formato das colunas da primeira.
  add column if not exists dialogos_rechamada text[] not null default '{}',
  add column if not exists mensagens_rechamada jsonb not null default '[]'::jsonb,
  add column if not exists recuperar_votos_desde timestamptz,
  add column if not exists recuperar_votos_falha_desde timestamptz,
  add column if not exists recuperar_votos_tentativas smallint not null default 0,
  add column if not exists votos_valem_desde timestamptz;
alter table public.abordagem_grupo_config
  drop constraint if exists abordagem_grupo_config_rechama_apos_dias_check;
alter table public.abordagem_grupo_config
  add constraint abordagem_grupo_config_rechama_apos_dias_check
  check (rechama_apos_dias is null or rechama_apos_dias between 1 and 90);
alter table public.abordagem_grupo_config
  drop constraint if exists abordagem_grupo_config_dialogos_rechamada_check;
alter table public.abordagem_grupo_config
  add constraint abordagem_grupo_config_dialogos_rechamada_check
  check (cardinality(dialogos_rechamada) <= 5 and array_to_string(dialogos_rechamada, ',') ~ '^([0-9a-f]{24}(,|$))*$');
alter table public.abordagem_grupo_config
  drop constraint if exists abordagem_grupo_config_mensagens_rechamada_check;
alter table public.abordagem_grupo_config
  add constraint abordagem_grupo_config_mensagens_rechamada_check
  check (jsonb_typeof(mensagens_rechamada) = 'array' and jsonb_array_length(mensagens_rechamada) <= 5);

comment on column public.abordagem_grupo_config.chama_sem_cadastro is
  'PC-124 (migration 9071): chama também quem vota em enquete que ninguém cadastrou, postada pelo próprio número ou por administrador do grupo. Desligada de fábrica.';
comment on column public.abordagem_grupo_config.rechama_apos_dias is
  'PC-124 (migration 9071): dias depois da última mensagem em que um voto novo põe de volta na fila quem já passou pela sequência. Vazio = nunca.';
comment on column public.abordagem_grupo_config.dialogos_rechamada is
  'PC-124 (migration 9071): diálogos da segunda chamada (voto novo de quem já passou pela sequência), na ordem dos toques. Vazio = ninguém é chamado de novo pela conexão externa.';
comment on column public.abordagem_grupo_config.mensagens_rechamada is
  'PC-124 (migration 9071): o mesmo, para o modo número próprio (formato de mensagens_canal_proprio).';
comment on column public.abordagem_grupo_config.recuperar_votos_falha_desde is
  'PC-124 (migration 9071): o voto mais antigo que falhou nesta passada da releitura (número não traduzido, banco fora); a passada seguinte recomeça dele.';
comment on column public.abordagem_grupo_config.votos_valem_desde is
  'PC-124 (migration 9071): a releitura nunca alcança voto anterior a esta hora (quem ligou a chave escolheu valer só dali para a frente). Vazio = até 7 dias para trás.';
comment on column public.abordagem_grupo_config.recuperar_votos_tentativas is
  'PC-124 (migration 9071): quantas passadas a releitura já repetiu por causa de voto que falhou.';
comment on column public.abordagem_grupo_config.recuperar_votos_desde is
  'PC-124 (migration 9071): pedido de reler os votos guardados a partir desta hora; o cron da abordagem anda e apaga.';

alter table public.abordagens_de_grupo
  add column if not exists enquete_vista_id uuid references public.enquetes_vistas(id) on delete set null,
  add column if not exists rechamada boolean not null default false;
comment on column public.abordagens_de_grupo.rechamada is
  'PC-124 (migration 9071): a pessoa voltou à fila por um voto novo e recebe a sequência da segunda chamada.';
create index if not exists abordagens_de_grupo_enquete_vista
  on public.abordagens_de_grupo (enquete_vista_id) where enquete_vista_id is not null;
