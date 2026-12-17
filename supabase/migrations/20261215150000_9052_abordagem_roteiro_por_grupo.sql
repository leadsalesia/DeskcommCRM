-- manifest: PC-076 — abordagem de quem entra no grupo: roteiro do 1º toque por grupo (`abordagem_grupo_config.dialogo_por_grupo`, chat id do grupo → id do diálogo). Grupo sem roteiro próprio usa o 1º da lista `dialogos`. Permite etiquetar e anotar a origem por grupo no diálogo da plataforma
-- 9052. Idempotente; apêndice igual no fim do baseline.sql.
alter table public.abordagem_grupo_config
  add column if not exists dialogo_por_grupo jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'abordagem_grupo_config_dialogo_por_grupo_objeto') then
    alter table public.abordagem_grupo_config
      add constraint abordagem_grupo_config_dialogo_por_grupo_objeto
      check (jsonb_typeof(dialogo_por_grupo) = 'object');
  end if;
end $$;
