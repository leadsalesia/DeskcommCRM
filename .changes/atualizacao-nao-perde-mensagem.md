---
impacto: capacidade_nova
secao: adicionado
titulo: A atualização do servidor não perde mais mensagem que chega por webhook
---
Enquanto o CRM fica parado para atualizar, o que chega por webhook (mensagem de cliente vinda de plataforma de atendimento, do WhatsApp oficial, do espelho do celular) agora é guardado no próprio servidor e entregue ao CRM, na ordem, assim que ele volta. Antes essas chamadas recebiam "indisponível", e quem envia e desiste rápido perdia a mensagem. Também fica coberto o intervalo entre o CRM subir e começar a responder. No fim da atualização a tela diz quantas mensagens foram guardadas e quantas foram entregues. Os avisos de pagamento ficam de fora de propósito: continuam recebendo "indisponível" e o provedor de pagamento tenta de novo sozinho. Nada a configurar; a página de aviso e o resto da atualização seguem iguais. Para desligar, `DESKCOMM_GUARDIAO_DE_WEBHOOKS=off` no `.env` volta ao comportamento anterior.
