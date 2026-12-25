/**
 * PC-104 — a chave "Só a agência gasta IA fora do atendimento", por organização.
 *
 * Mora em `organizations.settings.gasto_de_ia_so_da_agencia`: `{ ligado: boolean }`.
 *
 * Quem paga a IA é o administrador da INSTALAÇÃO. O atendimento do cliente final
 * é o uso contratado; testar agente, testar roteador, consultar o acervo, pedir
 * sugestão de resposta ou conversar com um caso gasta o mesmo crédito sem cliente
 * nenhum do outro lado. Ligada, só o administrador da instalação faz isso nesta
 * empresa — pela tela ou por chave de API.
 *
 * O que NUNCA passa por aqui: o turno do agente com o cliente. Ele monta as
 * ferramentas dentro do processo (`pickToolsFromMcp`), não pela porta `/api/mcp`.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes. Arquivo puro: tela, rotas e MCP leem daqui.
 */
import { z } from "zod";

/** O corpo que a tela grava em `PATCH /api/v1/settings/gasto-fora-do-atendimento`. */
export const gastoSoDaAgenciaSchema = z.strictObject({ ligado: z.boolean() });

export type ConfigGastoSoDaAgencia = z.infer<typeof gastoSoDaAgenciaSchema>;

export const CONFIG_GASTO_PADRAO: ConfigGastoSoDaAgencia = { ligado: false };

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configGastoSoDaAgencia(settings: unknown): ConfigGastoSoDaAgencia {
  const lido = gastoSoDaAgenciaSchema.safeParse(
    (settings as { gasto_de_ia_so_da_agencia?: unknown } | null | undefined)?.gasto_de_ia_so_da_agencia,
  );
  return lido.success ? lido.data : CONFIG_GASTO_PADRAO;
}

/**
 * Ferramentas do `/api/mcp` que chamam um modelo pago por conta própria.
 * `crm_search_knowledge` gera um embedding por pergunta. As demais só leem ou
 * gravam no banco (`crm_preparar_proposta` inclusive: lista modelos e campos).
 */
const FERRAMENTAS_QUE_GASTAM_IA: ReadonlySet<string> = new Set(["crm_search_knowledge"]);

/** A ferramenta some da conexão externa quando a chave está ligada? */
export function deGastoSoDaAgencia(ferramenta: string, ligado: boolean): boolean {
  return ligado && FERRAMENTAS_QUE_GASTAM_IA.has(ferramenta);
}
