import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { UsagePayload } from "@/lib/ai/usage/aggregate";
import { logger } from "@/lib/logger";

/**
 * Migration 9054 — a empresa num plano com franquia em TOKENS vê a IA só em
 * tokens. O dono da instalação revende a IA e põe o preço do pacote: mostrar o
 * custo em dinheiro na tela da empresa expõe a margem dele.
 *
 * Quem decide é o plano (`fn_franquia_de_tokens_do_plano`, nula com a cobrança
 * desligada ou plano em dólar). O admin da PLATAFORMA continua vendo o custo:
 * é ele quem precisa do número para dar preço.
 *
 * Leitura que falha devolve `false` (a tela fica como antes, com valores): a
 * mesma régua do resto da cobrança, que falha aberto na INFORMAÇÃO. O erro vai
 * para o log com a organização.
 */
export async function empresaVeIaSoEmTokens(
  admin: SupabaseClient,
  orgId: string,
  ehAdminDaPlataforma: boolean,
): Promise<boolean> {
  if (ehAdminDaPlataforma) return false;
  const { data, error } = await admin.rpc("fn_franquia_de_tokens_do_plano", { p_org: orgId });
  if (error) {
    logger.warn("cobranca.franquia_de_tokens_ilegivel", { organization_id: orgId, codigo: error.code ?? null });
    return false;
  }
  return (typeof data === "number" || typeof data === "string") && Number(data) > 0;
}

/**
 * O payload de Uso de IA sem nenhum valor em dinheiro: custo total, custo médio
 * por turno e a série de custo saem zerados/vazios. Tokens, chamadas, cache,
 * tempo e passagem para pessoa ficam. Puro — usado na rota e testado sozinho.
 */
export function usoSemDinheiro(payload: UsagePayload): UsagePayload {
  return {
    ...payload,
    totals: { ...payload.totals, cost_cents: 0, avg_cost_per_turn_cents: null },
    series: { ...payload.series, cost_cents: [] },
  };
}
