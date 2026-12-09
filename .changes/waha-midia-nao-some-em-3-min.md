---
impacto: nada_mudou
secao: corrigido
titulo: Áudio, foto e documento recebidos pelo WhatsApp por QR não ficam mais "Mídia indisponível" quando muitas mensagens chegam de uma vez
---
O WAHA apagava cada mídia 3 minutos depois de baixá-la e a guardava numa pasta temporária, perdida sempre que o contêiner era recriado. Quando o CRM demorava mais que isso para buscá-la (um lote de mensagens depois de uma reconexão, o banco lento, o processamento parado por alguns minutos), o áudio ou a foto do cliente virava "Mídia indisponível" sem volta. Agora o WAHA guarda a mídia no volume que a instalação já tinha e por 24 horas, tempo de sobra para o CRM copiá-la. Quem quiser outro prazo ajusta `WHATSAPP_FILES_LIFETIME` (em segundos) no `.env` — nunca `0`, que faz o WAHA não apagar mais nada e enche o disco; não é preciso fazer nada para receber o conserto.
