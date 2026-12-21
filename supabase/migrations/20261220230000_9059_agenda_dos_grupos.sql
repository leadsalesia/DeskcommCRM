-- manifest: PC-092 — agenda dos grupos: postagens programadas (texto, enquete do cadastro, áudio, imagem, vídeo e documento) que o número de QR manda nos grupos ligados, com ritmo por organização (até N por dia ou por semana), janela e dias; `agenda_grupos_config` (chave por organização, desligada) e `agenda_grupos_postagens` (uma linha por grupo e horário, até 60 dias à frente). As duas só do servidor (RLS sem policy, sem grant a anon/authenticated). Gatilhos de interação (resposta e reação à postagem) e o modo de chamar da abordagem (`abordagem_grupo_config.modo`: conexão externa ou canal próprio)
-- 9059: agenda dos grupos (PC-092).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- Quem agenda (a tela ou o conector da agência, pela rota) grava uma linha por
-- grupo e por horário em `agenda_grupos_postagens`. O cron `agenda-dos-grupos`
-- pega, a cada minuto, as vencidas de organização com a chave ligada e ativa,
-- reivindica uma por vez (agendada → enviando, compare-and-set) e manda pelo
-- número de QR que está no grupo. Enviada ou falhou: nunca reenvia.
--
--   * `agenda_grupos_config`: a chave (desligada) e o ritmo da organização:
--     `ritmo_unidade` ('dia' ou 'semana') e `ritmo_maximo` (postagens por grupo
--     nessa unidade), mais a janela e os dias em que a postagem pode sair.
--   * `agenda_grupos_postagens`: tipo em vocabulário fechado ('texto' ou
--     'enquete' nesta fase; mídia na fase 2), o texto OU o código da enquete do
--     cadastro (`enquetes_do_grupo`), o grupo (chat id, referência) e o número
--     de QR por onde sai. `serie_id` agrupa as repetições de uma mesma programação.
--
-- Nada de dado de lead: o conteúdo é do escritório para o grupo. Só do
-- servidor: RLS ligada sem policy, sem grant a anon/authenticated (molde da
-- 9049). A rota lê e grava com a organização da sessão. Número 9059, faixa do
-- fork. Idempotente; apêndice igual no fim do `baseline.sql` (só tabelas, sem função).

create table if not exists public.agenda_grupos_config (
  organization_id   uuid primary key references public.organizations(id) on delete cascade,
  ligada            boolean not null default false,
  -- Ritmo POR GRUPO: no máximo `ritmo_maximo` postagens por dia ou por semana.
  ritmo_unidade     text not null default 'dia' check (ritmo_unidade in ('dia', 'semana')),
  ritmo_maximo      smallint not null default 2 check (ritmo_maximo between 1 and 7),
  -- Janela no fuso da organização: hora de início (inclusiva) e de fim (exclusiva),
  -- dias da semana (0 = domingo … 6 = sábado).
  janela_inicio     smallint not null default 8  check (janela_inicio between 0 and 23),
  janela_fim        smallint not null default 20 check (janela_fim between 1 and 24),
  dias              smallint[] not null default '{1,2,3,4,5,6}'
                    check (cardinality(dias) between 1 and 7 and dias <@ array[0,1,2,3,4,5,6]::smallint[]),
  -- Gatilhos de interação (desligados): quem RESPONDE ou REAGE a uma postagem
  -- da agenda entra na fila da abordagem de grupo, como quem vota ou entra.
  gatilho_resposta  boolean not null default false,
  gatilho_reacao    boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint agenda_grupos_config_janela check (janela_fim > janela_inicio),
  -- "Até 5 por dia" é o teto diário; por semana, até 7.
  constraint agenda_grupos_config_ritmo check (ritmo_unidade = 'semana' or ritmo_maximo <= 5)
);

comment on table public.agenda_grupos_config is
  'PC-092 (migration 9059): a agenda dos grupos por organização (desligada). Ritmo por grupo (até N por dia ou por semana), janela e dias no fuso da organização. Só o servidor: RLS sem policy.';

create table if not exists public.agenda_grupos_postagens (
  id                  uuid primary key default gen_random_uuid(),
  organization_id     uuid not null references public.organizations(id) on delete cascade,
  -- O número de QR por onde sai (precisa estar no grupo).
  channel_session_id  uuid references public.channel_sessions(id) on delete set null,
  group_chat_id       text not null check (group_chat_id ~ '^[0-9-]+@g\.us$'),
  tipo                text not null check (tipo in ('texto', 'enquete', 'audio', 'imagem', 'video', 'documento')),
  -- O texto da postagem (tipo texto).
  texto               text check (texto is null or char_length(texto) between 1 and 4096),
  -- A mídia (áudio, imagem, vídeo, documento): o CAMINHO no bucket privado
  -- `whatsapp-media` (pasta da organização); o link é assinado na hora do envio.
  midia_path          text check (midia_path is null or char_length(midia_path) <= 300),
  midia_mime          text check (midia_mime is null or midia_mime ~ '^[a-z]+/[a-zA-Z0-9.+-]+$'),
  nome_arquivo        text check (nome_arquivo is null or char_length(nome_arquivo) between 1 and 200),
  -- Legenda da imagem, do vídeo ou do documento.
  legenda             text check (legenda is null or char_length(legenda) between 1 and 1024),
  -- O id da mensagem no WhatsApp depois de enviada (a resposta e a reação à
  -- postagem apontam para ele).
  mensagem_id         text check (mensagem_id is null or char_length(mensagem_id) <= 200),
  -- O código da enquete do cadastro (tipo enquete): pergunta e opções saem de lá.
  enquete_codigo      text check (enquete_codigo is null or enquete_codigo ~ '^[a-z0-9_-]{1,40}$'),
  enviar_em           timestamptz not null,
  status              text not null default 'agendada'
                      check (status in ('agendada', 'enviando', 'enviada', 'falhou', 'cancelada')),
  -- As repetições de uma mesma programação (cancelar a série inteira).
  serie_id            uuid,
  -- O erro do envio, já sem dígitos longos.
  erro                text check (erro is null or char_length(erro) <= 300),
  enviada_em          timestamptz,
  reivindicada_em     timestamptz,
  criado_por          uuid references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint agenda_grupos_postagens_conteudo check (
    (tipo = 'texto' and texto is not null and enquete_codigo is null and midia_path is null)
    or (tipo = 'enquete' and enquete_codigo is not null and texto is null and midia_path is null)
    or (tipo in ('audio', 'imagem', 'video', 'documento')
        and midia_path is not null and midia_mime is not null and texto is null and enquete_codigo is null)
  )
);

comment on table public.agenda_grupos_postagens is
  'PC-092 (migration 9059): uma postagem programada num grupo ligado (texto ou enquete do cadastro), pelo número de QR. Sai uma vez só (agendada → enviando → enviada/falhou); nunca reenvia. Só o servidor: RLS sem policy.';

-- A leitura do cron: as vencidas.
create index if not exists agenda_grupos_postagens_vencidas
  on public.agenda_grupos_postagens (status, enviar_em);
-- O ritmo e a lista da tela: por organização, grupo e horário.
create index if not exists agenda_grupos_postagens_do_grupo
  on public.agenda_grupos_postagens (organization_id, group_chat_id, enviar_em);
create index if not exists agenda_grupos_postagens_serie
  on public.agenda_grupos_postagens (organization_id, serie_id) where serie_id is not null;
create index if not exists agenda_grupos_postagens_sessao
  on public.agenda_grupos_postagens (channel_session_id);
create index if not exists agenda_grupos_postagens_criado_por
  on public.agenda_grupos_postagens (criado_por);
-- A resposta e a reação chegam com o id da mensagem citada.
create index if not exists agenda_grupos_postagens_mensagem
  on public.agenda_grupos_postagens (organization_id, mensagem_id) where mensagem_id is not null;

alter table public.agenda_grupos_config enable row level security;
alter table public.agenda_grupos_postagens enable row level security;
revoke all on public.agenda_grupos_config from public, anon, authenticated;
revoke all on public.agenda_grupos_postagens from public, anon, authenticated;
-- Sem DELETE de propósito: cancelar é `status = 'cancelada'` (o histórico fica).
revoke all on public.agenda_grupos_config from service_role;
revoke all on public.agenda_grupos_postagens from service_role;
grant select, insert, update on public.agenda_grupos_config to service_role;
grant select, insert, update on public.agenda_grupos_postagens to service_role;

drop trigger if exists trg_agenda_grupos_config_touch on public.agenda_grupos_config;
create trigger trg_agenda_grupos_config_touch
  before update on public.agenda_grupos_config
  for each row execute function public.fn_touch_updated_at();

drop trigger if exists trg_agenda_grupos_postagens_touch on public.agenda_grupos_postagens;
create trigger trg_agenda_grupos_postagens_touch
  before update on public.agenda_grupos_postagens
  for each row execute function public.fn_touch_updated_at();

-- ─── O modo de chamar da abordagem de grupo (tabela da 9049) ────────────────
--
-- 'conexao_externa' (o de hoje, padrão): o diálogo da plataforma de atendimento
-- externo, pela conexão oficial dela. 'canal_proprio': um número desta
-- organização no CRM (oficial com modelo aprovado, ou o próprio número de QR
-- com texto), abrindo a conversa e mandando pela porta de saída de toda
-- mensagem — as mensagens de cada toque ficam em `mensagens_canal_proprio`.
-- `limite_diario`: no máximo N primeiros toques por dia (anti-banimento).
alter table public.abordagem_grupo_config
  add column if not exists modo text not null default 'conexao_externa';
alter table public.abordagem_grupo_config
  add column if not exists canal_proprio_id uuid references public.channel_sessions(id) on delete set null;
alter table public.abordagem_grupo_config
  add column if not exists mensagens_canal_proprio jsonb not null default '[]'::jsonb;
alter table public.abordagem_grupo_config
  add column if not exists limite_diario smallint not null default 30;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'abordagem_grupo_config_modo_check') then
    alter table public.abordagem_grupo_config
      add constraint abordagem_grupo_config_modo_check check (modo in ('conexao_externa', 'canal_proprio'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'abordagem_grupo_config_mensagens_check') then
    alter table public.abordagem_grupo_config
      add constraint abordagem_grupo_config_mensagens_check
      check (jsonb_typeof(mensagens_canal_proprio) = 'array' and jsonb_array_length(mensagens_canal_proprio) <= 5);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'abordagem_grupo_config_limite_check') then
    alter table public.abordagem_grupo_config
      add constraint abordagem_grupo_config_limite_check check (limite_diario between 1 and 500);
  end if;
end $$;
create index if not exists abordagem_grupo_config_canal_proprio
  on public.abordagem_grupo_config (canal_proprio_id);
