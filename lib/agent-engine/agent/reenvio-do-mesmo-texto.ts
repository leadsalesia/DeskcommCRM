/**
 * ENVIO QUE FALHOU SE REPETE COM O MESMO TEXTO — A IA NÃO ESCREVE DE NOVO.
 *
 * Antes, quando o canal marcava a mensagem como `failed`, o turno lançava e a
 * fila re-tentava o turno INTEIRO: o modelo era chamado de novo e escrevia um
 * texto novo a cada tentativa. Em 30/11 (06h00–06h05) foram 15 mensagens
 * diferentes para 3 leads, 5 por lead, todas recusadas pelo canal, e ~48
 * chamadas pagas ao modelo por respostas que ninguém recebeu. Se o canal
 * voltasse no meio, o lead receberia uma resposta reescrita fora da ordem.
 *
 * Agora, na nova tentativa do MESMO job, antes de qualquer chamada de modelo:
 *   - lê o livro de envios (`send_ledger`) do job;
 *   - nenhuma linha `failed` → `nada`: o turno segue como sempre (1ª tentativa,
 *     ou falha que não chegou ao canal);
 *   - contato bloqueado (opt-out) ou falha que não é texto simples (modelo,
 *     mídia, corpo vazio) → `desistiu`: o job termina sem enviar e sem chamar o
 *     modelo. Reescrever é pior que não reenviar;
 *   - senão reenvia, na ordem, o MESMO corpo de cada `failed` pelo MESMO
 *     (job, seq). O livro gira a chave da linha `failed` e o envio sai com o
 *     texto que já passou pela cadeia de guardas na 1ª tentativa. `sent`,
 *     `already_sent` e `queued` contam como entregues a caminho → `reenviado`;
 *     `blocked` → `desistiu`; `failed`/`unavailable` → `falhou` (a fila tenta de
 *     novo, com a espera crescente dela, e segue insistindo depois de `max_attempts`: `insistencia.ts`).
 *
 * Ajustes da revisão independente (30/11, 1ª volta Reprovado):
 *   - o lead escreveu DEPOIS da 1ª falha → `nada`: o texto antigo foi escrito
 *     sem a mensagem nova; o turno roda normal, com o contexto novo;
 *   - bolha posterior já aceita (seq maior que o da falha) → `desistiu`: o
 *     reenvio sairia fora de ordem;
 *   - a mensagem da linha `failed` já consta como enviada/entregue/lida (ack
 *     tardio) → não reenvia (envio em dobro é pior que não-envio);
 *   - contato anonimizado → `desistiu` (LGPD: nada vai a ele, nunca);
 *   - `blocked` devolve o desfecho do canal para o turno aplicar o opt-out.
 *
 * Nenhum dado do lead vai para log: só job, seq e o desfecho.
 */
import type { ChannelAdapter, ChannelSendInput, ChannelSendResult } from '../channel-adapter';
import { reconcileAcceptedSend } from '../edge/crm/send-ledger';
import type { Queryable } from '../queue/queue';

export type DesfechoDoReenvio = 'nada' | 'reenviado' | 'desistiu' | 'falhou';

interface LinhaDoLivro {
  seq: number;
  status: string;
  /** Status da mensagem no CRM (ack do canal pode chegar depois do livro). */
  msg_status: string | null;
  body: string | null;
  type: string | null;
  template_name: string | null;
  media_url: string | null;
  /** PC-090: nota de voz do áudio pronto que guarda a fala só no CRM. */
  so_no_crm?: boolean;
}

export interface ReenvioInput {
  tenantId: string;
  leadId: string | null;
  conversationId: string;
  jobId: string;
  jobClaim?: ChannelSendInput['jobClaim'];
  agentOperation?: ChannelSendInput['agentOperation'];
  /** Opt-out lido na abertura do turno: bloqueado não recebe nada. */
  contatoBloqueado: boolean;
  /** LGPD lida na abertura do turno: anonimizado não recebe nada. */
  contatoAnonimizado: boolean;
}

export interface ResultadoDoReenvio {
  desfecho: DesfechoDoReenvio;
  reenviadas: number;
  /** Presente quando o canal vetou (opt-out): o turno aplica `applySendOutcome`. */
  bloqueio?: Extract<ChannelSendResult, { kind: 'blocked' }>;
}

const JA_SAIU = new Set(['sent', 'delivered', 'read']);

/** Só texto simples se repete sozinho: modelo e mídia têm regras próprias de envio. */
export function eTextoSimples(l: LinhaDoLivro): l is LinhaDoLivro & { body: string } {
  return (
    // PC-090: a nota de voz que saiu NO LUGAR do texto é a mesma bolha de texto —
    // o reenvio manda o corpo, e o canal decide de novo entre áudio e texto.
    (l.type === null || l.type === 'text' || (l.type === 'audio' && l.so_no_crm === true)) &&
    l.template_name === null &&
    l.media_url === null &&
    typeof l.body === 'string' &&
    l.body.trim().length > 0
  );
}

export async function reenviarOMesmoTexto(
  db: Queryable,
  canal: ChannelAdapter,
  input: ReenvioInput,
): Promise<ResultadoDoReenvio> {
  const { rows } = await db.query<LinhaDoLivro & { lead_escreveu_depois: boolean }>(
    `with livro as (
       select l.seq, l.status, l.created_at, m.status as msg_status, m.body, m.type,
              m.template_name, m.media_url,
              coalesce(m.metadata->>'legenda_so_no_crm', '') = 'true' as so_no_crm
         from send_ledger l
         left join messages m
           on m.organization_id = l.organization_id and m.id = l.crm_message_id
        where l.organization_id = $1 and l.job_id = $2
     )
     select livro.seq, livro.status, livro.msg_status, livro.body, livro.type,
            livro.template_name, livro.media_url, livro.so_no_crm,
            exists (
              select 1 from messages i
               where i.organization_id = $1 and i.conversation_id = $3
                 and i.direction = 'inbound'
                 and i.created_at > (select min(created_at) from livro where status = 'failed')
            ) as lead_escreveu_depois
       from livro
      order by livro.seq`,
    [input.tenantId, input.jobId, input.conversationId],
  );
  const falhas = rows.filter((r) => r.status === 'failed');
  if (falhas.length === 0) return { desfecho: 'nada', reenviadas: 0 };
  // Mensagem nova do lead depois da falha: o texto antigo não a viu.
  if (rows.some((r) => r.lead_escreveu_depois)) return { desfecho: 'nada', reenviadas: 0 };
  if (input.contatoBloqueado || input.contatoAnonimizado) return { desfecho: 'desistiu', reenviadas: 0 };
  if (!falhas.every(eTextoSimples)) return { desfecho: 'desistiu', reenviadas: 0 };
  const primeiraFalha = Math.min(...falhas.map((f) => f.seq));
  if (rows.some((r) => r.seq > primeiraFalha && r.status === 'accepted'))
    return { desfecho: 'desistiu', reenviadas: 0 };

  let reenviadas = 0;
  for (const falha of falhas) {
    if (falha.msg_status !== null && JA_SAIU.has(falha.msg_status)) {
      // Ack tardio: a mensagem saiu. Acerta o livro (accepted) e não reenvia.
      await reconcileAcceptedSend(db, { tenantId: input.tenantId, jobId: input.jobId, seq: falha.seq });
      continue;
    }
    const r = await canal.send({
      tenantId: input.tenantId,
      leadId: input.leadId,
      jobId: input.jobId,
      ...(input.jobClaim !== undefined ? { jobClaim: input.jobClaim } : {}),
      ...(input.agentOperation !== undefined ? { agentOperation: input.agentOperation } : {}),
      seq: falha.seq,
      conversationId: input.conversationId,
      body: falha.body as string,
    });
    if (r.kind === 'blocked') return { desfecho: 'desistiu', reenviadas, bloqueio: r };
    if (r.kind === 'failed' || r.kind === 'unavailable') return { desfecho: 'falhou', reenviadas };
    reenviadas += 1;
  }
  return { desfecho: 'reenviado', reenviadas };
}
