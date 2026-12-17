-- manifest: PC-082 — `system_version.disco_usado_pct` e `disco_medido_em`: o agente do host passa a mandar o uso do disco a cada batida, e a tela de Atualização avisa a partir de 85% (em 16/12/2026 a VPS chegou a 100% com imagens antigas e o upload de áudio parou em todas as organizações). Nulo = agente antigo; nada muda para quem não manda
-- 9055: disco do servidor na tela de Atualização (PC-082).
--
-- Só duas colunas novas, nulas, na linha única de system_version. Idempotente;
-- apêndice igual no fim do baseline.

alter table public.system_version
  add column if not exists disco_usado_pct smallint;
alter table public.system_version
  add column if not exists disco_medido_em timestamptz;
comment on column public.system_version.disco_usado_pct is
  'Uso do disco do host (onde o Docker guarda as imagens), em %, medido pelo agent.sh a cada batida. Nulo = agente antigo ou não mediu. A tela de Atualização avisa a partir de 85% (PC-082).';
comment on column public.system_version.disco_medido_em is
  'Quando o agente mediu o disco pela última vez. Nulo = nunca mediu.';
