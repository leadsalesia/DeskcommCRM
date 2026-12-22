-- manifest: 9064 código de recuperação — a tabela passa a ser só do servidor; a sessão do usuário perde o privilégio que nenhuma tela usa
-- Complementa a 9060. Cadastro, renovação e uso do código passam pela service role, e
-- nenhum código do app lê esta tabela pela sessão: o privilégio sobrando sai.
revoke all on table public.user_recovery_codes from anon, authenticated;
