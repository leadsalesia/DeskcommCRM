-- manifest: 9064 código de recuperação — a tabela passa a ser só do servidor; a sessão do usuário perde o privilégio que nenhuma tela usa
-- Complementa a 9060. Cadastro, renovação e uso do código passam pela service role, e
-- nenhum código do app lê esta tabela pela sessão: o privilégio sobrando sai.
--
-- Os códigos emitidos antes desta versão não eram aceitos no login: saem uma vez só, e
-- quem tem a verificação ligada gera novos. O comentário da tabela marca que a limpeza
-- já aconteceu: ele sobrevive a backup e restauração, e um GRANT que volte não a repete.
do $$
begin
  if coalesce(obj_description('public.user_recovery_codes'::regclass, 'pg_class'), '') not like '%[9064]%' then
    delete from public.user_recovery_codes;
    comment on table public.user_recovery_codes is
      'Códigos de recuperação das duas etapas (sha256). Só a service role alcança. [9064]';
  end if;
end $$;
revoke all on table public.user_recovery_codes from anon, authenticated;
