import { jaNaoHaOQueResponder } from "@/lib/agent-engine/queue/espera-de-saldo";
import type { JobRow, Queryable } from "@/lib/agent-engine/queue/queue";
import { AgenteRepublicadoError } from "@/lib/atendimento/fronteira";

/**
 * O turno de quem escreveu se refaz com a versão nova do agente (PC-112). Só o
 * `inbound_turn`: ali há uma pessoa esperando. Follow-up e resposta de caso têm
 * o próprio descarte, com aviso, e continuam nele.
 *
 * E só enquanto ainda há o que responder. Depois da última bolha o turno ainda
 * trabalha (resumo, ficha), e a publicação que cai ali não deixou ninguém
 * esperando: refazer mandaria outra pergunta por cima da resposta que já saiu,
 * porque o livro de envios barra por posição, não por conteúdo. Pelo mesmo
 * motivo, a resposta que já saiu em parte também não se refaz.
 *
 * Sem conseguir ler a conversa, descarta como sempre: envio em dobro é pior que
 * não-envio.
 */
export async function refazComAVersaoNova(
  db: Queryable,
  error: unknown,
  job: Pick<JobRow, "kind" | "organization_id" | "payload">,
): Promise<boolean> {
  if (!(error instanceof AgenteRepublicadoError) || job.kind !== "inbound_turn") return false;
  try {
    return !(await jaNaoHaOQueResponder(db, job));
  } catch {
    return false;
  }
}
