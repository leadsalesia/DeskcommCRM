/**
 * PC-069 — ajustar a IA pela conversa: vocabulário e limites.
 *
 * O administrador clica numa mensagem da IA no Inbox e escreve "não faça isso,
 * faça assim". O ajuste fica numa camada própria (`ai_ajustes_pela_conversa`,
 * migration 9048), lida a cada turno, e vale já na resposta seguinte — sem
 * versão nova do prompt e sem chamar IA nenhuma ao salvar.
 *
 * Arquivo puro: a migration, as rotas, a tela e o turno leem daqui.
 */

/**
 * Espelha `ai_ajustes_pela_conversa_estado_check` (9048). Par cobrado por
 * `tests/invariants/vocabulario-banco-x-typescript.test.ts`.
 *
 *   ativo        entra no prompt do agente
 *   desligado    saiu do prompt por um clique; religar devolve
 *   incorporado  virou texto de uma versão do prompt; fica só como histórico
 */
export const ESTADOS_DO_AJUSTE = ["ativo", "desligado", "incorporado"] as const;
export type EstadoDoAjuste = (typeof ESTADOS_DO_AJUSTE)[number];

/** "O que ela não deve fazer" — opcional. Espelha o CHECK da coluna. */
export const MAX_NAO_FACA = 200;
/** "Como deve fazer" — obrigatório. Espelha o CHECK da coluna. */
export const MAX_FACA = 300;

/**
 * Teto de ajustes ATIVOS que um agente lê (os dele mais os que valem para todos
 * os agentes da empresa). Cada ajuste ativo aumenta o que a IA lê em toda
 * resposta; passado o teto, a tela pede para desligar um antes — e o caminho
 * certo é levar os ajustes para o texto do agente e marcá-los como incorporados.
 */
export const TETO_DE_AJUSTES_ATIVOS_POR_AGENTE = 12;
