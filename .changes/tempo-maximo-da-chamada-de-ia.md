---
impacto: nada_mudou
secao: corrigido
titulo: A resposta da IA não fica mais 10 minutos parada quando o provedor de IA não responde
---
Quando a conexão com o provedor de IA congelava (sem resposta e sem erro), o atendimento ficava parado até o sistema desistir, depois de cerca de 10 minutos, e a IA era chamada de novo do zero, gastando outra vez. Agora cada pedido ao provedor tem um tempo máximo de 90 segundos (variável `LLM_REQUEST_TIMEOUT_MS`, em milissegundos, no mínimo 10000; `0` volta ao comportamento antigo), e a busca na base de conhecimento durante a conversa tem um de 60 segundos (a indexação de documentos não muda). Passado esse tempo, a falha aparece em Execuções e o atendimento é tentado de novo em segundos. A transcrição de áudio e o processamento de mídia não mudam.
