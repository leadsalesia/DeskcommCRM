import type { JobRow } from "@/lib/agent-engine/queue/queue";
import { AgenteRepublicadoError } from "@/lib/atendimento/fronteira";

/**
 * O turno de quem escreveu se refaz com a versão nova do agente (PC-112). Só o
 * `inbound_turn`: ali há uma pessoa esperando. Follow-up e resposta de caso têm
 * o próprio descarte, com aviso, e continuam nele. A repetição usa a mesma conta
 * de tentativas da fila, e o livro de envios impede a bolha que já saiu de sair
 * de novo.
 */
export function refazComAVersaoNova(error: unknown, job: Pick<JobRow, "kind">): boolean {
  return error instanceof AgenteRepublicadoError && job.kind === "inbound_turn";
}
