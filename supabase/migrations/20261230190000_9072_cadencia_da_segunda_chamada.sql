-- manifest: PC-125 — a segunda chamada de quem vota de novo tem o próprio espaço entre os toques: `abordagem_grupo_config.intervalo_rechamada_h` (12 a 168 horas; vazio = o mesmo da primeira sequência)
-- 9072: cadência da segunda chamada (PC-125).
--
-- A segunda chamada (9071) usava o mesmo espaço da primeira sequência. A empresa
-- pode querer uma de 24 em 24 horas e a outra de 2 em 2 dias. Coluna vazia (o
-- padrão) = nada muda. Sem dado migrado. Idempotente; apêndice igual no baseline.

alter table public.abordagem_grupo_config
  add column if not exists intervalo_rechamada_h smallint;
alter table public.abordagem_grupo_config
  drop constraint if exists abordagem_grupo_config_intervalo_rechamada_h_check;
alter table public.abordagem_grupo_config
  add constraint abordagem_grupo_config_intervalo_rechamada_h_check
  check (intervalo_rechamada_h is null or intervalo_rechamada_h between 12 and 168);
comment on column public.abordagem_grupo_config.intervalo_rechamada_h is
  'PC-125 (migration 9072): horas entre um toque e o seguinte da segunda chamada. Vazio = as mesmas da primeira sequência.';
