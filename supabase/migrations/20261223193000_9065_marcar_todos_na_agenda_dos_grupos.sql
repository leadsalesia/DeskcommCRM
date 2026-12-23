-- manifest: agenda dos grupos — `agenda_grupos_postagens.marcar_todos` (falso de fábrica): a postagem que pedir marca todo mundo do grupo; as outras seguem sem marcar ninguém.
-- ─── Marcar todos na postagem do grupo (tabela da 9059) ─────────────────────
--
-- A escolha é da POSTAGEM, nunca da organização: falso é o de hoje (ninguém é
-- marcado), e só vira verdadeiro quando quem programa pede.
alter table public.agenda_grupos_postagens
  add column if not exists marcar_todos boolean not null default false;

notify pgrst, 'reload schema';
