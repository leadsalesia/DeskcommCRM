import type { Pool } from "pg";
import { ehConexaoQueNaoAbriu } from "@/lib/agent-engine/db/pool";
import type { Logger } from "@/lib/agent-engine/obs/logger";
import { claimOfJob } from "@/lib/agent-engine/queue/claim";
import { cancelJob, failJob, type JobRow } from "@/lib/agent-engine/queue/queue";
import { avisarRespostaDeCasoObsoleto } from "@/lib/atendimento/aviso-caso-obsoleto";
import { descartarFollowupObsoleto } from "@/lib/atendimento/descartar-followup-obsoleto";
import { StaleServiceBoundaryError } from "@/lib/atendimento/fronteira";

/** Quantas vezes insiste em registrar a falha quando a conexão nova não abre. */
const TENTATIVAS_SEM_CONEXAO = 3;

/** Disposição usada pelo catch real do worker, sem iniciar seus loops no teste.
 * O lease original protege toda escrita; nunca cancela o trabalho de outro ciclo.
 *
 * Insiste só quando a conexão não chegou a abrir: as aberturas falham em grupo, e
 * desistir na primeira devolveria o job ao reaper, que são os 10 min de espera que
 * o teto da abertura existe para evitar. Não há pausa entre as tentativas porque
 * cada uma já esperou o teto. Qualquer outro erro sobe na hora, como antes.
 */
export async function disporJobAposFalha(
  pool: Pool,
  job: JobRow,
  workerId: string,
  error: unknown,
  terminal: boolean,
  log: Pick<Logger, "warn">,
): Promise<void> {
  for (let tentativa = 1; ; tentativa++) {
    try {
      return await disporUmaVez(pool, job, workerId, error, terminal, log);
    } catch (err) {
      if (!ehConexaoQueNaoAbriu(err) || tentativa >= TENTATIVAS_SEM_CONEXAO) throw err;
      log.warn("conexão não abriu ao registrar a falha do job, tentando de novo", {
        job_id: job.id,
        tentativa,
      });
    }
  }
}

async function disporUmaVez(
  pool: Pool,
  job: JobRow,
  workerId: string,
  error: unknown,
  terminal: boolean,
  log: Pick<Logger, "warn">,
): Promise<void> {
  if (
    error instanceof StaleServiceBoundaryError &&
    job.kind === "case_reply_turn" &&
    typeof job.payload.case_id === "string"
  ) {
    await avisarRespostaDeCasoObsoleto(pool, job.organization_id, job.payload.case_id);
  }
  if (error instanceof StaleServiceBoundaryError && job.kind === "followup_turn") {
    await descartarFollowupObsoleto(pool, job, workerId, log);
  } else if (terminal) {
    const reason = error instanceof Error ? error.message : String(error);
    await cancelJob(pool, job.id, workerId, (reason.split("\n", 1)[0] ?? "").slice(0, 300), claimOfJob(job)?.acquired_at);
  } else {
    await failJob(pool, job.id, workerId, error, claimOfJob(job)?.acquired_at);
  }
}
