---
impacto: nada_mudou
secao: corrigido
titulo: Envio do CRM por um número não vira mais "a equipe assumiu" no outro número do mesmo aparelho, e regra de mensagem recebida passa a enxergar o negócio
---
Quando o mesmo WhatsApp está conectado por dois caminhos (o número oficial e o QR do mesmo aparelho), o que o CRM mandava por um voltava pelo outro como "saída pelo celular". Isso fazia o CRM entender que a equipe tinha assumido a conversa: a IA calava e o follow-up parava. Agora o CRM reconhece esse eco como envio próprio. Também corrigido: uma regra automática com o gatilho "mensagem recebida" e uma condição sobre o negócio (por exemplo, "card na etapa X") nunca disparava, porque o negócio de quem escreveu não chegava à regra. Agora chega: é o negócio aberto mais recente do contato, preferindo o funil padrão.
