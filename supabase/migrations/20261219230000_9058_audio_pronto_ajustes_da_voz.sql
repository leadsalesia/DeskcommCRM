-- manifest: PC-089 — áudio pronto: `ai_voz_da_organizacao` ganha os ajustes da voz que a ElevenLabs aceita na gravação (estabilidade, similaridade, estilo, idioma) e o efeito "microfone de celular" aplicado na conversão para nota de voz. Tudo nulo/desligado = gravação como antes. Sem dado migrado
-- 9058: ajustes da voz do áudio pronto (PC-089).
--
-- O operador testa a voz no site da ElevenLabs (estabilidade, similaridade,
-- estilo, idioma) e quer o MESMO som no CRM. Antes, a gravação mandava só o
-- texto, a voz e o modelo, e a ElevenLabs usava o padrão da voz. Agora a conta
-- da organização guarda os ajustes e cada gravação nova os manda.
--
-- `efeito_celular`: a voz limpa demais soa falsa numa nota de voz do WhatsApp.
-- Ligado, a conversão (ffmpeg, já usada para virar ogg/opus) corta graves e
-- agudos, comprime e põe um leve chiado — como um áudio gravado no celular.
-- Vale para as gravações feitas depois; quem quer nas antigas grava de novo.
--
-- Colunas novas nulas (ajustes) ou false (efeito): o comportamento de hoje.
-- Idempotente; apêndice igual no fim do `baseline.sql`. Faixa do fork.

alter table public.ai_voz_da_organizacao
  add column if not exists estabilidade numeric(3,2)
    check (estabilidade is null or (estabilidade >= 0 and estabilidade <= 1)),
  add column if not exists similaridade numeric(3,2)
    check (similaridade is null or (similaridade >= 0 and similaridade <= 1)),
  add column if not exists estilo numeric(3,2)
    check (estilo is null or (estilo >= 0 and estilo <= 1)),
  add column if not exists idioma text
    check (idioma is null or idioma ~ '^[a-z]{2}$'),
  add column if not exists efeito_celular boolean not null default false;

comment on column public.ai_voz_da_organizacao.efeito_celular is
  'PC-089 (migration 9058): ligado, a conversão para nota de voz aplica o filtro de microfone de celular (lib/voz/nota-de-voz.ts). Vale para gravações novas.';

notify pgrst, 'reload schema';
