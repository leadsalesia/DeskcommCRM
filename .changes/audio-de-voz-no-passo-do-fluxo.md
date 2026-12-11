---
impacto: capacidade_nova
secao: Follow-up
titulo: Passo de mensagem do fluxo envia áudio de voz, e a inscrição pode escolher o número
---
O passo de mensagem do follow-up passa a aceitar, além de imagem e PDF, um áudio de voz `.ogg`. Ele chega ao cliente como áudio gravado na hora (a bolha de voz do WhatsApp), sem legenda. A frase que vem depois do áudio fica no passo seguinte. A inscrição manual pela API aceita `channel_session_id`, para a conversa sair pelo número escolhido. Sem esse campo, a escolha continua como antes.
