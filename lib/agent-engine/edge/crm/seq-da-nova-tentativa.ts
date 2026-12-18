/**
 * PC-083 — O MESMO JOB, RODANDO DE NOVO, NÃO REUSA O NÚMERO DE UMA MENSAGEM QUE
 * JÁ SAIU QUANDO O LEAD ESCREVEU DEPOIS DELA.
 *
 * A identidade de cada envio do turno no livro de envios é (job, seq), e o
 * `seq` do turno começava em zero a cada execução. Quando a 1ª execução
 * mandava a mensagem e depois travava (a fila a dá por morta pelo
 * `visibility timeout` e roda o job de novo), a 2ª relia a conversa — já com a
 * mensagem NOVA do lead que chegou no meio — e escrevia a resposta certa. Só
 * que ela saía com o seq 1, o mesmo da mensagem já aceita: o livro devolvia
 * `already_sent` e o texto novo NUNCA chegava ao canal, sem erro e sem rastro.
 * O modelo lia "enviada", o resumo da conversa gravava a pergunta como feita e
 * o turno seguinte ficava calado esperando a resposta do lead.
 * Medido em 17/12/2026: 23 turnos numa organização e 8 noutra, em 14 dias.
 *
 * O mesmo efeito vem por outras portas que não gastam tentativa: a espera por
 * saldo do provedor e o adiamento da agenda devolvem o job à fila com
 * `attempts` intacto, e a mensagem nova do lead entra nesse job pendente. Por
 * isso a leitura vale para TODA execução, não só para `attempts > 1`.
 *
 * Vale só para o `inbound_turn` (quem chama decide): no follow-up e na
 * resposta de caso a mensagem nova do lead já tem o próprio job de resposta, e
 * numerar depois mandaria uma fala a mais por cima dela. Nesses tipos a base é
 * sempre zero e a colisão no livro segue suprimindo a repetição.
 *
 * A régua, nas duas direções:
 *   - o lead escreveu DEPOIS da primeira mensagem que já saiu deste job → as
 *     mensagens novas numeram depois da maior que saiu: elas respondem a algo
 *     que a execução anterior não viu, e precisam chegar;
 *   - o lead NÃO escreveu → base zero, como antes: a colisão com o seq já
 *     aceito segue suprimindo a fala repetida (job retomado sem nada novo). A mesma régua de `lead_escreveu_depois` do
 *     reenvio do mesmo texto (`reenvio-do-mesmo-texto.ts`).
 *
 * "Já saiu" = `accepted` ou `queued` no livro, ou `requested` cuja mensagem
 * existe e saiu (o worker morreu entre o canal aceitar e o livro registrar:
 * reusar esse seq devolveria `sent` com a mensagem ANTIGA e perderia a nova).
 * `failed` e `vetoed` não contam: o reenvio do mesmo texto e o opt-out
 * continuam donos dessas linhas, pelo MESMO (job, seq). O recibo do diálogo da
 * plataforma (`SEQ_DO_DIALOGO_DA_PLATAFORMA`) não é fala do turno.
 *
 * Módulo próprio de propósito: `send-ledger` é substituído inteiro nos dublês
 * dos testes do turno, e a função sumiria junto (mesma razão de
 * `seq-do-dialogo.ts`).
 */
import type { Queryable } from "../../queue/queue";
import { SEQ_DO_DIALOGO_DA_PLATAFORMA } from "./seq-do-dialogo";

/** Status do livro em que a mensagem do (job, seq) já foi aceita pelo canal ou está a caminho. */
export const STATUS_DO_LIVRO_QUE_SAIU = ["accepted", "queued"] as const;
/** Status da mensagem que provam que uma linha `requested` saiu (o livro não chegou a registrar). */
export const STATUS_DA_MENSAGEM_QUE_SAIU = ["queued", "sent", "delivered", "read"] as const;

export interface SaidasAnterioresDoJob {
  /** Maior `seq` deste job que já saiu (0 = nenhum). */
  maiorSeqQueSaiu: number;
  /** Há mensagem do lead nesta conversa depois da 1ª que já saiu deste job. */
  leadEscreveuDepois: boolean;
}

export async function lerSaidasAnterioresDoJob(
  db: Queryable,
  organizationId: string,
  jobId: string,
  conversationId: string,
): Promise<SaidasAnterioresDoJob> {
  const { rows } = await db.query<{ maior_seq: number | string | null; lead_escreveu_depois: boolean | null }>(
    `with saiu as (
       select l.seq, l.created_at
         from send_ledger l
        where l.organization_id = $1
          and l.job_id = $2
          and l.seq < $5
          and (
            l.status = any($4::text[])
            or (
              l.status = 'requested'
              and exists (
                select 1 from messages m
                 where m.organization_id = l.organization_id
                   and m.id = l.id
                   and m.status = any($6::text[])
              )
            )
          )
     )
     select (select max(seq) from saiu) as maior_seq,
            exists (
              select 1 from messages i
               where i.organization_id = $1
                 and i.conversation_id = $3
                 and i.direction = 'inbound'
                 and i.created_at > (select min(created_at) from saiu)
            ) as lead_escreveu_depois`,
    [
      organizationId,
      jobId,
      conversationId,
      [...STATUS_DO_LIVRO_QUE_SAIU],
      SEQ_DO_DIALOGO_DA_PLATAFORMA,
      [...STATUS_DA_MENSAGEM_QUE_SAIU],
    ],
  );
  const n = Number(rows[0]?.maior_seq ?? 0);
  return {
    maiorSeqQueSaiu: Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0,
    leadEscreveuDepois: rows[0]?.lead_escreveu_depois === true,
  };
}

/** A base do `seq` das mensagens novas desta execução (a régua do cabeçalho). */
export function seqBaseDaExecucao(saidas: SaidasAnterioresDoJob): number {
  return saidas.leadEscreveuDepois ? saidas.maiorSeqQueSaiu : 0;
}
