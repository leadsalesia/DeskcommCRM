/**
 * PC-069 — ajustes da IA pela conversa, do lado do turno.
 *
 * O administrador clica numa mensagem da IA e escreve "não faça isso, faça
 * assim" (`ai_ajustes_pela_conversa`, migration 9048). Aqui o turno lê os
 * ajustes ATIVOS que valem para o agente que vai responder — os dele e os que
 * valem para todos os agentes da empresa — e os entrega como bloco do prefixo
 * estável, logo depois da memória da organização.
 *
 * Resolvido no início de CADA run, sem cache de processo, como a memória:
 * gravar ou desligar um ajuste ⇒ a resposta seguinte já vale.
 *
 * Uma consulta só, e a chave da empresa vem junto: com a chave desligada (ou
 * ilegível) o resultado é lista vazia e o prompt é o de antes, byte a byte.
 * Quem decide "está ligada" é o MESMO parser da tela e das rotas
 * (`lerChaveDoAjustePelaConversa`) — um `->>'ligado' = 'true'` aqui seria uma
 * segunda regra, e a tela e o motor passariam a poder discordar.
 */
import type pg from 'pg';

import { lerChaveDoAjustePelaConversa } from '@/lib/ai/ajustes-pela-conversa/config';
import { TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } from '@/lib/ai/ajustes-pela-conversa/vocabulario';
import type { AjusteNoPrompt } from '@/lib/ai/ajustes-pela-conversa/texto';

interface Linha {
  chave: unknown;
  id: string | null;
  nao_faca: string | null;
  faca: string | null;
}

/**
 * Os ajustes ativos que o agente lê neste turno, na ordem em que foram criados
 * (estável: `created_at`, `id`). `agentId` nulo = turno sem agente publicado:
 * só os ajustes que valem para todos.
 *
 * O teto é reaplicado aqui (os mais antigos ficam): a rota já recusa o que o
 * ultrapassa, mas é a leitura que protege o tamanho do prompt.
 */
export async function loadAjustesPelaConversa(
  db: pg.Pool,
  tenantId: string,
  agentId: string | null,
): Promise<AjusteNoPrompt[]> {
  const { rows } = await db.query<Linha>(
    `select o.settings->'ajuste_pela_conversa' as chave, a.id, a.nao_faca, a.faca
       from organizations o
       left join ai_ajustes_pela_conversa a
         on a.organization_id = o.id
        and a.estado = 'ativo'
        and (a.agent_id is null or a.agent_id = $2)
      where o.id = $1
      order by a.created_at asc nulls last, a.id asc
      limit $3`,
    [tenantId, agentId, TETO_DE_AJUSTES_ATIVOS_POR_AGENTE],
  );
  if (!lerChaveDoAjustePelaConversa(rows[0]?.chave).ligado) return [];
  const ajustes: AjusteNoPrompt[] = [];
  for (const r of rows) {
    if (r.id !== null && r.faca !== null) ajustes.push({ id: r.id, nao_faca: r.nao_faca, faca: r.faca });
  }
  return ajustes;
}
