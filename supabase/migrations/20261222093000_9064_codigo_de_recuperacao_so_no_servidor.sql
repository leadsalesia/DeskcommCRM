-- manifest: 9064 código de recuperação — a tabela passa a ser só do servidor; a sessão do usuário perde o privilégio que nenhuma tela usa
-- Complementa a 9060. Cadastro, renovação e uso do código passam pela service role, e
-- nenhum código do app lê esta tabela pela sessão: o privilégio sobrando sai.
--
-- Os códigos emitidos antes desta versão não eram aceitos no login: saem uma vez só, e
-- quem tem a verificação ligada gera novos. O privilégio que ainda existe é o marcador
-- da primeira aplicação; reaplicar não toca nos códigos novos.
do $$
begin
  if has_table_privilege('authenticated', 'public.user_recovery_codes', 'SELECT') then
    delete from public.user_recovery_codes;
  end if;
end $$;
revoke all on table public.user_recovery_codes from anon, authenticated;
