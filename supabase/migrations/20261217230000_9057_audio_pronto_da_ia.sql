-- manifest: PC-084 — áudio pronto da IA: `ai_voz_da_organizacao` guarda, por organização, a chave da ElevenLabs cifrada (AES-GCM, como as credenciais de IA), a voz e o modelo; `ai_audios_prontos` guarda as falas gravadas uma vez (texto exato, hash da frase normalizada, caminho no Storage). Com a chave `settings.audio_pronto` ligada (nasce desligada), a bolha da IA cujo texto é igual a uma fala gravada sai antes como nota de voz. Só do servidor (RLS sem policy, sem grant a anon/authenticated, sem DELETE nem para o service_role)
-- 9057: áudio pronto da IA (PC-084).
--
-- ─── O caminho ──────────────────────────────────────────────────────────────
--
-- A tela (Configurações › Atendimento) guarda a chave da ElevenLabs e escolhe a
-- voz. O operador escreve as frases (ex.: a apresentação do agente e a 2ª
-- mensagem com os nomes mais comuns) e o CRM gera cada uma UMA vez na
-- ElevenLabs, converte para nota de voz (ogg/opus) e guarda no Storage. Nenhuma
-- chamada à ElevenLabs acontece no turno: o custo é só na geração.
--
-- No turno, com `organizations.settings.audio_pronto.ligado = true`, a bolha de
-- texto da IA é normalizada (espaços, caixa) e procurada pelo hash. Achou uma
-- fala ATIVA: o áudio sai antes do texto, como nota de voz. Não achou, ou o
-- áudio falhou: só o texto, como sempre. Chave desligada = nada muda.
--
-- Só do servidor: RLS ligada sem policy, sem grant a anon/authenticated (molde
-- de `ai_padroes_de_resposta`, 9050). Sem DELETE nem para o service_role: fala
-- se desativa, não se apaga. Sem dado migrado. Número 9057, faixa do fork.
-- Idempotente; apêndice igual no fim do `baseline.sql`.

create table if not exists public.ai_voz_da_organizacao (
  organization_id   uuid primary key references public.organizations(id) on delete cascade,
  provedor          text not null default 'elevenlabs' check (provedor in ('elevenlabs')),
  api_key_encrypted bytea,
  api_key_iv        bytea,
  api_key_tag       bytea,
  api_key_last4     text,
  voice_id          text check (voice_id is null or voice_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  voice_nome        text check (voice_nome is null or char_length(voice_nome) <= 120),
  model_id          text not null default 'eleven_multilingual_v2'
                      check (model_id ~ '^[a-z0-9_]{1,64}$'),
  validada_em       timestamptz,
  created_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

comment on table public.ai_voz_da_organizacao is
  'PC-084 (migration 9057): a conta da ElevenLabs da organização (chave cifrada como em ai_provider_credentials, últimos 4, voz e modelo). Usada só para GERAR as falas guardadas em ai_audios_prontos, nunca no turno. Só o servidor: RLS sem policy.';

create table if not exists public.ai_audios_prontos (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  texto            text not null check (char_length(btrim(texto)) between 1 and 600),
  -- sha256 hex da frase normalizada (lib/voz/frase.ts). É a chave da busca no turno.
  frase_hash       text not null check (frase_hash ~ '^[0-9a-f]{64}$'),
  storage_path     text not null check (char_length(storage_path) between 1 and 400),
  mime             text not null default 'audio/ogg;codecs=opus',
  bytes            integer not null check (bytes > 0),
  caracteres       integer not null check (caracteres > 0),
  voice_id         text not null,
  model_id         text not null,
  ativo            boolean not null default true,
  created_by       uuid,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint ai_audios_prontos_frase_unica unique (organization_id, frase_hash)
);

comment on table public.ai_audios_prontos is
  'PC-084 (migration 9057): falas gravadas uma vez na ElevenLabs. Com settings.audio_pronto ligado, a bolha da IA cujo texto normalizado tem o mesmo hash de uma fala ATIVA sai antes como nota de voz. Texto escrito pelo operador, sem dado de cliente. Só o servidor: RLS sem policy.';

alter table public.ai_voz_da_organizacao enable row level security;
revoke all on public.ai_voz_da_organizacao from public, anon, authenticated;
revoke all on public.ai_voz_da_organizacao from service_role;
grant select, insert, update on public.ai_voz_da_organizacao to service_role;

alter table public.ai_audios_prontos enable row level security;
revoke all on public.ai_audios_prontos from public, anon, authenticated;
-- Sem DELETE de propósito: fala se desativa, não se apaga.
revoke all on public.ai_audios_prontos from service_role;
grant select, insert, update on public.ai_audios_prontos to service_role;

drop trigger if exists trg_ai_voz_da_organizacao_touch on public.ai_voz_da_organizacao;
create trigger trg_ai_voz_da_organizacao_touch
  before update on public.ai_voz_da_organizacao
  for each row execute function public.fn_touch_updated_at();

drop trigger if exists trg_ai_audios_prontos_touch on public.ai_audios_prontos;
create trigger trg_ai_audios_prontos_touch
  before update on public.ai_audios_prontos
  for each row execute function public.fn_touch_updated_at();
