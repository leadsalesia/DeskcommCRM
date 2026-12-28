/**
 * A marca da mensagem SÓ REGISTRADA (`messages.metadata.so_registro`).
 *
 * Quem já falou com a equipe e volta a escrever na plataforma de atendimento
 * entra no CRM pelo endereço `?modo=registro` (`entrada.ts`): a mensagem é
 * gravada para as métricas e o histórico, e quem responde é a equipe, lá.
 *
 * A gravação sozinha já emite `message.received`, e há consumidor dele que
 * responde, inscreve em follow-up, gasta crédito ou interrompe gente. Quem lê a
 * marca é o dreno (`lib/event-log/drain.ts`), e o distribuidor só entrega o
 * evento a quem declara que roda (`naMensagemSoRegistrada`). A varredura de
 * silêncio, que não passa por evento, lê a marca ela mesma. O pedido de resposta
 * da IA nem chega a ser emitido: ver `aplicarEfeitosDoSoRegistro` em
 * `../pos-entrada.ts`.
 *
 * Limite conhecido: a automação "N dias sem mensagem" conta a mensagem
 * registrada como mensagem, em quem tem negócio aberto.
 *
 * Mora num arquivo sem dependência nenhuma para esses leitores não trazerem a
 * ingestão inteira junto.
 */
export const MARCA_SO_REGISTRO = "so_registro";

/** Leitura estrita: só o booleano `true` conta. */
export function mensagemSoRegistrada(metadata: unknown): boolean {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>)[MARCA_SO_REGISTRO] === true;
}
