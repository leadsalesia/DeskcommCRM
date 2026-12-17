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
 * desligada ou plano em dólar).
 *
 * Vale para QUEM ESTIVER DENTRO da organização, o admin da plataforma inclusive
 * (decisão do dono em 16/12/2026). Antes ele era exceção e seguia vendo o custo
 * em reais nas telas da empresa — e é ele quem abre essas telas junto com o
 * cliente ou manda o print. O custo, para dar preço, ele lê fora da
 * organização: em /admin › Usage e em /admin › Cobrança.
 *
 * Leitura que falha devolve `true`: falha FECHADO, escondendo o dinheiro. O
 * erro de antes (falhar aberto, mostrando valores) mostraria a margem do dono à
 * empresa justo quando o banco engasga; esconder o custo de uma empresa em
 * dólar por um instante não custa nada. O erro vai para o log com a organização.
 */
export async function empresaVeIaSoEmTokens(admin: SupabaseClient, orgId: string): Promise<boolean> {
  const { data, error } = await admin.rpc("fn_franquia_de_tokens_do_plano", { p_org: orgId });
  if (error) {
    logger.warn("cobranca.franquia_de_tokens_ilegivel", { organization_id: orgId, codigo: error.code ?? null });
    return true;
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
