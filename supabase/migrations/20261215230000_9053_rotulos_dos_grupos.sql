-- manifest: PC-080 — `abordagem_grupo_config.rotulos` (jsonb `{chat id do grupo: rótulo}`, ex. "Grupo 5"): o rótulo que o campo `{grupo}` do título da agenda usa quando o contato veio de um grupo observado. Vazio por padrão = nenhum título muda
-- 9053: rótulo de cada grupo observado, para o título da agenda (PC-080).
--
-- O modelo do título (PC-044) ganha o campo `{grupo}`. Ele vira o rótulo do
-- grupo de onde o contato veio, achado pelo HMAC do telefone em
-- `abordagens_de_grupo`; contato que não veio de grupo, ou grupo sem rótulo,
-- deixa o campo vazio e o título sai como sempre. A tabela continua só do
-- servidor (RLS sem policy). Idempotente; apêndice igual no fim do baseline.

alter table public.abordagem_grupo_config
  add column if not exists rotulos jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'abordagem_grupo_config_rotulos_objeto'
       and conrelid = 'public.abordagem_grupo_config'::regclass
  ) then
    update public.abordagem_grupo_config set rotulos = '{}'::jsonb where jsonb_typeof(rotulos) <> 'object';
    alter table public.abordagem_grupo_config
      add constraint abordagem_grupo_config_rotulos_objeto check (jsonb_typeof(rotulos) = 'object');
  end if;
end $$;
