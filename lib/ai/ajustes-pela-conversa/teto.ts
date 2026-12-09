/**
 * PC-069 — a conta do teto de ajustes ativos. Pura.
 *
 * Um agente lê os ajustes DELE mais os que valem para TODOS os agentes da
 * empresa (`agent_id` nulo). O teto é sobre o que cada agente lê:
 *
 *   - ajuste novo para UM agente → cabe se (os de todos + os dele) < teto;
 *   - ajuste novo para TODOS     → cabe se (os de todos + os do agente mais
 *     carregado) < teto, porque ele passa a ser lido por todos.
 */
import { TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } from "./vocabulario";

/** Quantos ajustes ativos o agente mais carregado passaria a ler. */
export function ativosQueOAgenteLeria(
  ativos: ReadonlyArray<{ agent_id: string | null }>,
  agentId: string | null,
): number {
  const deTodos = ativos.filter((a) => a.agent_id === null).length;
  if (agentId !== null) return deTodos + ativos.filter((a) => a.agent_id === agentId).length;
  const porAgente = new Map<string, number>();
  for (const a of ativos) {
    if (a.agent_id !== null) porAgente.set(a.agent_id, (porAgente.get(a.agent_id) ?? 0) + 1);
  }
  return deTodos + Math.max(0, ...porAgente.values());
}

/** Cabe mais um ajuste ativo com este alcance (`agentId` nulo = todos os agentes)? */
export function cabeMaisUmAjuste(
  ativos: ReadonlyArray<{ agent_id: string | null }>,
  agentId: string | null,
  teto: number = TETO_DE_AJUSTES_ATIVOS_POR_AGENTE,
): boolean {
  return ativosQueOAgenteLeria(ativos, agentId) < teto;
}
