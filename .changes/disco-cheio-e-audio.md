---
impacto: capacidade_nova
secao: corrigido
titulo: Disco do servidor sob controle — imagens antigas apagadas sozinhas, aviso na tela e áudio que diz o motivo quando falha
---
Cada atualização baixava as imagens novas e deixava as antigas no disco para sempre, até a VPS encher. Com o disco cheio, o áudio gravado no Inbox parava de sair (a tela dizia só "Erro inesperado"), enquanto imagem e PDF passavam. Agora o `update.sh`, ao terminar bem, apaga as imagens que nenhum contêiner usa e têm mais de 20 dias; o agente do servidor mede o disco a cada 5 minutos e, passando de 85%, faz a mesma limpeza (no máximo uma vez por hora, nunca no meio de uma atualização). Volumes, contêineres e dados não são tocados. A tela Configurações › Atualização mostra um aviso quando o disco passa de 85%. O envio de áudio sem espaço em disco passa a recusar com a frase "O servidor está sem espaço em disco para preparar o áudio", resposta do servidor sem corpo deixa de virar "Erro inesperado", e o microfone bloqueado volta a dizer que é o microfone. Nada a fazer: chega com a atualização.
