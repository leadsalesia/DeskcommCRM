---
impacto: capacidade_nova
secao: adicionado
titulo: Passo de mensagem do fluxo envia áudio de voz, e a inscrição pode escolher o número
---
O passo de mensagem do follow-up passa a aceitar, além de imagem e PDF, um áudio de voz `.ogg`. Ele chega ao cliente como áudio gravado na hora (a bolha de voz do WhatsApp), sem legenda, e a frase que vem depois do áudio fica no passo seguinte. O áudio sobe por `POST /api/v1/ai/followups/media`, que guarda o arquivo na pasta privada da organização e devolve um link assinado, válido por 30 dias, para colar no passo. A inscrição manual pela API aceita `channel_session_id`, para a conversa sair pelo número escolhido. Sem esse campo, a escolha continua como antes.
