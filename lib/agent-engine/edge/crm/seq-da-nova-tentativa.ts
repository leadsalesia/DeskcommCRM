/**
 * PC-083 — A NOVA TENTATIVA DO MESMO TURNO NÃO REUSA O NÚMERO DE UMA MENSAGEM
 * QUE JÁ SAIU.
 *
 * A identidade de cada envio do turno no livro de envios é (job, seq), e o
 * `seq` do turno começava em zero a cada tentativa. Quando a 1ª tentativa
 * mandava a mensagem e depois travava (a fila a dá por morta pelo
 * `visibility timeout` e roda o job de novo), a 2ª tentativa relia a conversa
 * — já com a mensagem NOVA do lead que chegou no meio — e escrevia a resposta
 * certa. Só que ela saía com o seq 1, o mesmo da mensagem já aceita: o livro
 * devolvia `already_sent` e o texto novo NUNCA chegava ao canal, sem erro e sem
 * rastro. O modelo lia "enviada", o resumo da conversa gravava a pergunta como
 * feita e o turno seguinte ficava calado esperando a resposta do lead.
 * Medido em 17/12/2026: 23 turnos na Samantha e 8 na Bórbora em 14 dias.
 *
 * Esta é a base do `seq` na nova tentativa: o maior `seq` que o canal já
 * aceitou ou enfileirou neste job. As mensagens NOVAS numeram a partir dela.
 *
 * O que fica como estava, de propósito:
 *   - `failed`: o reenvio do mesmo texto (`reenvio-do-mesmo-texto.ts`) e o
 *     `rotate` do livro continuam donos dessa linha, pelo MESMO (job, seq);
 *   - `vetoed`: a colisão segue devolvendo `blocked` (opt-out irrevogável);
 *   - `requested` (o worker morreu no meio do envio, sem saber se saiu): segue
 *     no caminho de reconciliação pelo mesmo (job, seq);
 *   - o recibo do diálogo da plataforma (`SEQ_DO_DIALOGO_DA_PLATAFORMA`) não é
 *     fala do turno e fica fora da conta.
 *
 * Envio em dobro: a 2ª tentativa que reescrever QUASE o mesmo texto já aceito é
 * barrada pela trava de repetição entre turnos (PC-018), que lê as mensagens da
 * IA anteriores ao início do turno — as da 1ª tentativa inclusive.
 *
 * Módulo próprio de propósito: `send-ledger` é substituído inteiro nos dublês
 * dos testes do turno, e a função sumiria junto (mesma razão de
 * `seq-do-dialogo.ts`).
 */
import type { Queryable } from "../../queue/queue";
import { SEQ_DO_DIALOGO_DA_PLATAFORMA } from "./seq-do-dialogo";

/** Estados em que a mensagem do (job, seq) já foi aceita pelo canal ou está a caminho. */
export const STATUS_QUE_JA_SAIRAM = ["accepted", "queued"] as const;

export async function seqBaseDaNovaTentativa(
  db: Queryable,
  organizationId: string,
  jobId: string,
): Promise<number> {
  const { rows } = await db.query<{ seq: number | string | null }>(
    `select max(seq) as seq
       from send_ledger
      where organization_id = $1
        and job_id = $2
        and status = any($3::text[])
        and seq < $4`,
    [organizationId, jobId, [...STATUS_QUE_JA_SAIRAM], SEQ_DO_DIALOGO_DA_PLATAFORMA],
  );
  const n = Number(rows[0]?.seq ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}
