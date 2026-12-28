-- manifest: agenda dos grupos — os tipos 'abrir_grupo' e 'fechar_grupo' em `agenda_grupos_postagens`: na hora marcada, o número de QR (administrador do grupo) libera ou restringe quem escreve, sem mandar mensagem.
-- ─── Abrir e fechar o grupo pela agenda (tabela da 9059) ────────────────────
--
-- Dois tipos novos em `agenda_grupos_postagens`: 'abrir_grupo' (todo mundo
-- escreve) e 'fechar_grupo' (só administradores). Não levam conteúdo nenhum:
-- mudam a configuração do grupo na hora marcada, pelo mesmo cron, com o mesmo
-- "sai uma vez só". Nada muda nas linhas que já existem.
--
-- As duas travas são recriadas com o nome que a 9059 deu a elas.
alter table public.agenda_grupos_postagens
  drop constraint if exists agenda_grupos_postagens_tipo_check;
alter table public.agenda_grupos_postagens
  add constraint agenda_grupos_postagens_tipo_check
  check (tipo in ('texto', 'enquete', 'audio', 'imagem', 'video', 'documento', 'abrir_grupo', 'fechar_grupo'));

alter table public.agenda_grupos_postagens
  drop constraint if exists agenda_grupos_postagens_conteudo;
alter table public.agenda_grupos_postagens
  add constraint agenda_grupos_postagens_conteudo check (
    (tipo = 'texto' and texto is not null and enquete_codigo is null and midia_path is null)
    or (tipo = 'enquete' and enquete_codigo is not null and texto is null and midia_path is null)
    or (tipo in ('audio', 'imagem', 'video', 'documento')
        and midia_path is not null and midia_mime is not null and texto is null and enquete_codigo is null)
    or (tipo in ('abrir_grupo', 'fechar_grupo')
        and texto is null and enquete_codigo is null and midia_path is null and midia_mime is null
        and nome_arquivo is null and legenda is null and not marcar_todos)
  );

notify pgrst, 'reload schema';
