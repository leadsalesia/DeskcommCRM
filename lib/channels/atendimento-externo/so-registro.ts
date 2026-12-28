/**
 * A marca da mensagem SÓ REGISTRADA (`messages.metadata.so_registro`).
 *
 * Quem já falou com a equipe e volta a escrever na plataforma de atendimento
 * entra no CRM pelo endereço `?modo=registro` (`entrada.ts`): a mensagem é
 * gravada para as métricas e o histórico, e quem responde é a equipe, lá.
 *
 * A gravação sozinha já emite `message.received`, e há consumidor dele que
 * gasta crédito (clima e pedidos do cliente) ou interrompe gente (o aviso no
 * celular). Eles leem esta marca e param. O pedido de resposta da IA nem chega
 * a ser emitido: ver `aplicarEfeitosDoSoRegistro` em `../pos-entrada.ts`.
 *
 * Mora num arquivo sem dependência nenhuma para o worker e o aviso lerem a
 * marca sem trazer a ingestão inteira junto.
 */
export const MARCA_SO_REGISTRO = "so_registro";

/** Leitura estrita: só o booleano `true` conta. */
export function mensagemSoRegistrada(metadata: unknown): boolean {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>)[MARCA_SO_REGISTRO] === true;
}
