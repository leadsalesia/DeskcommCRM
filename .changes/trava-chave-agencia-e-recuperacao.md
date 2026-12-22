---
impacto: nada_mudou
secao: corrigido
titulo: Chave da agência e código de recuperação ficam só na mão do servidor (fecha duas brechas)
---
Duas travas de banco, sem ação de quem opera a VPS (o kit já configura a service role): a chave da agência (acesso a todas as empresas) deixa de poder ser criada por um administrador de empresa pela tela — só o servidor da instalação a cria; e o código de recuperação do segundo fator passa a ser gravado só pelo servidor, fechando o caminho em que alguém com apenas a senha plantava um código e derrubava o 2FA. Em uso normal nada muda.
