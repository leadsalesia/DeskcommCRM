/**
 * A RESPOSTA A UM CLIENTE NÃO É DESCARTADA NA 5ª FALHA — ela insiste, e avisa.
 *
 * ## O que acontecia
 *
 * Todo job morria ao esgotar `max_attempts` (5). Para um trabalho de bastidor é o
 * certo; para a resposta a quem escreveu, "morto" quer dizer que o cliente ficou
 * falando sozinho, e só sabia disso quem abrisse a Central e entendesse
 * "kind=inbound_turn; attempts=5". Medido em 29/12/2026: o processo da IA caiu
 * cinco vezes por causa de PDFs de OUTRAS conversas, a resposta de um cliente que
 * estava em andamento nas cinco foi descartada, e ele seguia sem resposta no dia
 * seguinte. Decisão do dono do produto (30/12/2026): a IA não desiste, tenta de
 * novo em pouco tempo, e o cliente não fica sem resposta.
 *
 * ## O que muda, só para `inbound_turn`
 *
 *   - passadas as 5 tentativas rápidas, o job continua `pending`: a cada 2 min na
 *     primeira meia hora, a cada 10 min até 6 h, a cada 30 min depois;
 *   - na 5ª falha a Central recebe UM aviso apontando a CONVERSA, para uma pessoa
 *     poder responder antes; ele se fecha sozinho quando a resposta sai;
 *   - se alguém do nosso lado respondeu nesse meio-tempo, o job se encerra sem falar
 *     (`jaNaoHaOQueResponder`, a mesma régua da espera de saldo);
 *   - mensagem nova do cliente não espera junto: abre o próprio job
 *     (`debounce.ts` não dá carona em job que está insistindo).
 *
 * ## Por que há um fim (23 h), e por que os intervalos crescem
 *
 * Passadas 24 h da última mensagem do cliente, o WhatsApp oficial recusa resposta
 * livre: insistir além disso não chega a ninguém. Ali o job morre como antes, com
 * o `job_dead` na Central. Os intervalos crescem porque o job pode ser, ele mesmo,
 * o que derruba o worker: insistir de 10 em 10 s derrubaria a resposta dos outros.
 *
 * As réguas são SQL e moram em `queue.ts` (`SQL_DESISTE`, `SQL_INSISTE`,
 * `SQL_PROXIMA_TENTATIVA`): o reaper decide em lote, no mesmo statement que solta o
 * job, e aquele módulo não importa nada em runtime. Aqui fica o que o worker chama.
 */
import { KIND_DO_AVISO_DE_INSISTENCIA, TITULO_DA_INSISTENCIA, type JobRow, type Queryable } from './queue';

/** Este job já passou das tentativas rápidas? (depois do claim, que incrementa) */
export function estaInsistindo(job: Pick<JobRow, 'kind' | 'attempts' | 'max_attempts'>): boolean {
  return job.kind === 'inbound_turn' && job.attempts > job.max_attempts;
}

/** A conversa foi respondida: o aviso se fecha, senão mandaria alguém responder de novo. */
export async function encerrarAvisoDaInsistencia(
  db: Queryable,
  job: Pick<JobRow, 'organization_id' | 'payload'>,
): Promise<number> {
  const { rowCount } = await db.query(
    `update agent_inbox_items
        set status = 'resolved', resolved_at = now()
      where organization_id = $1 and kind = $2 and status = 'open'
        and title = $3 and ref_id::text = $4`,
    [
      job.organization_id,
      KIND_DO_AVISO_DE_INSISTENCIA,
      TITULO_DA_INSISTENCIA,
      String(job.payload.conversation_id ?? ''),
    ],
  );
  return rowCount ?? 0;
}
