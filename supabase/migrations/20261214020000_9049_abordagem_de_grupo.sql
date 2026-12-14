-- manifest: PC-076 — quem entra num grupo observado recebe, pelo número oficial da plataforma de atendimento, uma sequência de até 5 diálogos (um por toque, espaçados), que para quando a pessoa responde: `abordagem_grupo_config` (chave por organização, desligada; conexão oficial, diálogos, grupos observados, janela, espaçamento, números ignorados) e `abordagens_de_grupo` (uma linha por pessoa e organização; o telefone some quando a sequência termina e fica só o HMAC dele (pseudônimo, chave do servidor) para nunca abordar duas vezes). As duas só do servidor (RLS sem policy, sem grant a anon/authenticated)
-- 9049: abordagem de quem entra no grupo (PC-076).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- Um número da organização conectado por QR (WAHA) só OBSERVA os grupos: o
-- aviso `group.v2.participants` (type = join) de um grupo da lista vira uma
-- linha em `abordagens_de_grupo`. Nada sai pelo número de QR. O cron
-- `abordagem-de-grupo` manda, dentro da janela da organização e um por vez,
-- o 1º diálogo pela conexão OFICIAL da plataforma de atendimento (`chat_add`
-- com `dialog_id`: o diálogo manda o modelo aprovado da Meta e marca o chat
-- para a resposta ir à IA); os toques seguintes (`dialog_execute`) só saem
-- para quem ainda não respondeu. Respondeu, saiu do grupo, já era contato ou
-- está na lista de ignorados: para.
--
--   * `abordagem_grupo_config`: a chave (desligada) e o resto da configuração.
--     Os grupos são REFERÊNCIA (o chat id do WhatsApp); o nome vem do número na
--     hora de mostrar.
--   * `abordagens_de_grupo`: o estado de cada pessoa. `telefone_hash` (HMAC-SHA-256
--     da forma canônica, com chave do servidor) é o que impede a segunda abordagem; `telefone` existe
--     só enquanto a sequência anda e é apagado quando ela termina (LGPD: o
--     número de quem entrou num grupo não fica guardado sem uso).
--
-- As duas são só do servidor: RLS ligada sem policy, sem grant a
-- anon/authenticated (molde de `enquetes_config`, 9041). A tela lê e grava pela
-- rota, com a organização da sessão. Sem dado migrado. Número 9049, faixa do
-- fork. Idempotente; apêndice igual no fim do `baseline.sql` (só tabelas, sem função).

create table if not exists public.abordagem_grupo_config (
  organization_id        uuid primary key references public.organizations(id) on delete cascade,
  ligada                 boolean not null default false,
  -- A conexão OFICIAL da plataforma de atendimento por onde a abordagem sai.
  conexao_oficial_id     uuid references public.channel_sessions(id) on delete set null,
  -- Ids dos diálogos da plataforma, na ordem dos toques (1º, 2º, 3º…).
  dialogos               text[] not null default '{}'
                         check (cardinality(dialogos) <= 5 and array_to_string(dialogos, ',') ~ '^([0-9a-f]{24}(,|$))*$'),
  -- Chat ids dos grupos observados (referência; o nome vem do número).
  grupos                 text[] not null default '{}'
                         check (cardinality(grupos) <= 30 and array_to_string(grupos, ',') ~ '^([0-9-]+@g\.us(,|$))*$'),
  -- Janela no fuso da organização: hora de início (inclusiva) e de fim (exclusiva),
  -- dias da semana (0 = domingo … 6 = sábado).
  janela_inicio          smallint not null default 9  check (janela_inicio between 0 and 23),
  janela_fim             smallint not null default 19 check (janela_fim between 1 and 24),
  dias                   smallint[] not null default '{1,2,3,4,5,6}'
                         check (cardinality(dias) between 1 and 7 and dias <@ array[0,1,2,3,4,5,6]::smallint[]),
  -- Espaço mínimo entre dois envios da organização, e entre dois toques da mesma pessoa.
  intervalo_envios_s     integer not null default 120 check (intervalo_envios_s between 120 and 3600),
  intervalo_toques_h     integer not null default 24  check (intervalo_toques_h between 12 and 168),
  -- Números que nunca são abordados (equipe, administradores do grupo), só dígitos.
  numeros_ignorados      text[] not null default '{}'
                         check (cardinality(numeros_ignorados) <= 100 and array_to_string(numeros_ignorados, ',') ~ '^([0-9]{10,15}(,|$))*$'),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint abordagem_grupo_config_janela check (janela_fim > janela_inicio)
);

comment on table public.abordagem_grupo_config is
  'PC-076 (migration 9049): a abordagem de quem entra nos grupos, por organização (desligada). Conexão oficial por onde sai, diálogos da plataforma na ordem dos toques, grupos observados (chat id), janela no fuso da organização, espaçamentos e números ignorados. Só o servidor: RLS sem policy.';

create table if not exists public.abordagens_de_grupo (
  id                  uuid primary key default gen_random_uuid(),
  organization_id     uuid not null references public.organizations(id) on delete cascade,
  -- HMAC-SHA-256 (hex) da forma canônica do telefone, com chave do servidor:
  -- impede a segunda abordagem. É dado pseudonimizado (não reversível sem a
  -- chave), não anônimo.
  telefone_hash       text not null check (telefone_hash ~ '^[0-9a-f]{64}$'),
  -- Só enquanto a sequência anda; apagado quando ela termina.
  telefone            text check (telefone is null or telefone ~ '^[0-9]{10,15}$'),
  group_chat_id       text not null check (group_chat_id ~ '^[0-9-]+@g\.us$'),
  observado_por       uuid references public.channel_sessions(id) on delete set null,
  estado              text not null default 'pendente'
                      check (estado in ('pendente', 'enviando', 'em_sequencia', 'respondeu', 'concluida', 'descartada', 'falhou')),
  motivo              text check (motivo is null or motivo in (
                        'ja_e_contato', 'numero_ignorado', 'saiu_do_grupo', 'grupo_fora_da_lista',
                        'sem_configuracao', 'sem_credencial', 'bloqueado', 'expirou')),
  toques              smallint not null default 0 check (toques between 0 and 5),
  proximo_toque_em    timestamptz,
  primeiro_toque_em   timestamptz,
  ultimo_toque_em     timestamptz,
  -- O erro da plataforma, já sem dígitos longos.
  ultimo_erro         text check (ultimo_erro is null or char_length(ultimo_erro) <= 300),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint abordagens_de_grupo_uma_por_pessoa unique (organization_id, telefone_hash),
  -- Sequência terminada não guarda o número.
  constraint abordagens_de_grupo_telefone_so_enquanto_anda
    check (estado in ('pendente', 'enviando', 'em_sequencia') or telefone is null)
);

comment on table public.abordagens_de_grupo is
  'PC-076 (migration 9049): uma pessoa que entrou num grupo observado e a sequência de abordagem dela pelo número oficial. telefone_hash impede a segunda abordagem; telefone só existe enquanto a sequência anda. Só o servidor: RLS sem policy.';

-- A leitura do cron: a próxima da organização que já pode sair.
create index if not exists abordagens_de_grupo_da_fila
  on public.abordagens_de_grupo (organization_id, estado, proximo_toque_em);
-- No máximo UM envio em andamento por organização: duas rodadas do cron que
-- passem juntas pela fila não reivindicam duas pessoas (a segunda recebe 23505
-- e espera). É o que segura o espaço entre envios.
create unique index if not exists abordagens_de_grupo_um_envio_por_organizacao
  on public.abordagens_de_grupo (organization_id) where estado = 'enviando';
-- O espaçamento entre envios: o último toque da organização.
create index if not exists abordagens_de_grupo_ultimo_toque
  on public.abordagens_de_grupo (organization_id, ultimo_toque_em desc);
create index if not exists abordagens_de_grupo_observado_por
  on public.abordagens_de_grupo (observado_por);
create index if not exists abordagem_grupo_config_conexao
  on public.abordagem_grupo_config (conexao_oficial_id);

alter table public.abordagem_grupo_config enable row level security;
alter table public.abordagens_de_grupo enable row level security;
revoke all on public.abordagem_grupo_config from public, anon, authenticated;
revoke all on public.abordagens_de_grupo from public, anon, authenticated;
-- Sem DELETE de propósito: a linha é o que impede a segunda abordagem.
revoke all on public.abordagem_grupo_config from service_role;
revoke all on public.abordagens_de_grupo from service_role;
grant select, insert, update on public.abordagem_grupo_config to service_role;
grant select, insert, update on public.abordagens_de_grupo to service_role;

drop trigger if exists trg_abordagem_grupo_config_touch on public.abordagem_grupo_config;
create trigger trg_abordagem_grupo_config_touch
  before update on public.abordagem_grupo_config
  for each row execute function public.fn_touch_updated_at();

drop trigger if exists trg_abordagens_de_grupo_touch on public.abordagens_de_grupo;
create trigger trg_abordagens_de_grupo_touch
  before update on public.abordagens_de_grupo
  for each row execute function public.fn_touch_updated_at();
