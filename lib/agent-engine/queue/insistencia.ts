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
 *     primeira meia hora, a cada 10 min até 6 h, a cada 30 min depois (mais espaçado
 *     quando o que falhou foi o worker, ou quando o modelo já foi pago várias vezes);
 *   - na 5ª falha a Central recebe UM aviso apontando a CONVERSA, para uma pessoa
 *     poder responder antes;
 *   - se uma PESSOA respondeu nesse meio-tempo, o job se encerra sem falar;
 *   - mensagem nova do cliente não espera junto: abre o próprio job (`debounce.ts` não
 *     dá carona em job que está insistindo), e o antigo sai de cena em favor dele.
 *
 * ## Por que há um fim (23 h)
 *
 * Passadas 24 h da última mensagem do cliente, o WhatsApp oficial recusa resposta
 * livre: insistir além disso não chega a ninguém. Ali o job morre como antes, com
 * o `job_dead` na Central.
 *
 * ## Por que não é a régua da espera de saldo (`jaNaoHaOQueResponder`)
 *
 * Aquela olha `conversations.last_outbound_at`, e o envio RECUSADO pelo canal também
 * carimba essa coluna. Aqui a recusa é justamente o motivo de insistir: cinco recusas
 * seguidas contariam como "cliente respondido" e o aviso se fecharia com zero mensagem
 * entregue (achado da revisão independente). Mensagem da IA ou de automação também não
 * encerra: pode ser a 1ª bolha deste mesmo turno, a fala de quem passou a conversa ou
 * o "estou ouvindo o seu áudio". E o que sai do CELULAR só conta quando a equipe de fato
 * assumiu: a saudação automática do WhatsApp Business chega com a mesma origem. Outro turno da IA que já respondeu é visto pelo
 * próprio turno (`ultimaInboundJaRespondida`).
 *
 * As réguas de quando desistir e quando tentar são SQL e moram em `queue.ts`: o reaper
 * decide em lote, no mesmo statement que solta o job, e aquele módulo não importa nada
 * em runtime. Aqui fica o que o worker chama.
 */
import { esperouPorSaldo, jaNaoHaOQueResponder } from './espera-de-saldo';
import { KIND_DO_AVISO_DE_INSISTENCIA, TITULO_DA_INSISTENCIA, type JobRow, type Queryable } from './queue';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Este job já passou das tentativas rápidas? (depois do claim, que incrementa) */
export function estaInsistindo(job: Pick<JobRow, 'kind' | 'attempts' | 'max_attempts'>): boolean {
  return job.kind === 'inbound_turn' && job.attempts > job.max_attempts;
}

export type MotivoParaNaoResponder =
  | 'respondida_durante_a_espera_de_saldo'
  | 'uma_pessoa_respondeu'
  | 'ha_resposta_para_mensagem_mais_nova';

/**
 * O job voltou depois de esperar (saldo) ou de falhar muito: ainda há o que responder?
 * `null` = sim, siga. O worker chama antes de todo turno.
 */
export async function motivoParaNaoResponder(
  db: Queryable,
  job: Pick<
    JobRow,
    'id' | 'kind' | 'attempts' | 'max_attempts' | 'last_error' | 'organization_id' | 'contact_id' | 'payload'
  >,
): Promise<MotivoParaNaoResponder | null> {
  if (!estaInsistindo(job)) {
    return esperouPorSaldo(job) && (await jaNaoHaOQueResponder(db, job))
      ? 'respondida_durante_a_espera_de_saldo'
      : null;
  }
  const conversa = job.payload.conversation_id;
  if (typeof conversa !== 'string' || !UUID.test(conversa)) return null;
  const { rows } = await db.query<{ pessoa: boolean; mais_nova: boolean }>(
    `with este as (
       select created_at from job_queue where id = $3 and organization_id = $1
     ),
     ultima as (
       select max(created_at) as em from messages
        where organization_id = $1 and conversation_id = $2 and direction = 'inbound'
     )
     select exists (
              select 1 from messages m, este, ultima
               where m.organization_id = $1 and m.conversation_id = $2
                 and m.direction = 'outbound' and m.status <> 'failed'
                 and m.created_at > greatest(este.created_at, coalesce(ultima.em, este.created_at))
                 and (m.sent_via in ('user', 'crm')
                      -- equipeAssumiuRespondendo já separa a pessoa da saudação
                      -- automática, e é ela quem carimba a passagem.
                      or (m.sent_via = 'external_device' and exists (
                            select 1 from conversations c
                             where c.id = $2 and c.organization_id = $1
                               and c.last_handoff_at > este.created_at)))
            ) as pessoa,
            exists (
              select 1 from job_queue j, este
               where j.organization_id = $1 and j.contact_id = $4 and j.id <> $3
                 and j.kind = 'inbound_turn' and j.status = 'pending'
                 and j.created_at > este.created_at
                 and j.payload->>'conversation_id' = $2::uuid::text
                 -- em hold, o mais novo pode nunca rodar; e o turno de uma passagem
                 -- sai sem falar quando vê mensagem nova: nenhum dos dois substitui este.
                 and not (j.payload ? 'held_run_after')
                 and not (j.payload ? 'passagem_id')
            ) as mais_nova`,
    [job.organization_id, conversa, job.id, job.contact_id],
  );
  if (rows[0]?.pessoa === true) return 'uma_pessoa_respondeu';
  if (rows[0]?.mais_nova === true) return 'ha_resposta_para_mensagem_mais_nova';
  return null;
}

/**
 * Fecha os avisos das conversas que não têm mais resposta a caminho. Olha QUALQUER
 * resposta na fila, e não só a que insiste: quando a mensagem nova assume o lugar da
 * antiga, o cliente continua esperando.
 *
 * É uma varredura, e não um "fechar o meu": o job sai de cena por vários caminhos (resposta enviada,
 * pessoa que assumiu e o gatilho do banco interrompeu, opt-out, fim das 23 h), e um
 * aviso esquecido mandaria alguém responder quem já foi atendido e esconderia a
 * próxima falha daquele cliente, porque só um fica aberto por conversa.
 */
export async function encerrarAvisosDaInsistencia(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `update agent_inbox_items a
        set status = 'resolved', resolved_at = now()
      where a.kind = $1 and a.title = $2 and a.status = 'open'
        and not exists (
          select 1 from job_queue j
           where j.organization_id = a.organization_id and j.kind = 'inbound_turn'
             and j.status in ('pending', 'running')
             and j.payload->>'conversation_id' = a.ref_id::text)`,
    [KIND_DO_AVISO_DE_INSISTENCIA, TITULO_DA_INSISTENCIA],
  );
  return rowCount ?? 0;
}
