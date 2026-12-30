/**
 * O PEDIDO de reler os votos que o arquivo de webhooks ainda guarda (PC-124).
 *
 * É uma data em `abordagem_grupo_config.recuperar_votos_desde`, gravada quando a
 * empresa liga a chave, cadastra uma enquete, troca uma opção para "chamar" ou
 * quando se confirma que quem postou administra o grupo. Quem relê é o cron da
 * abordagem (`recuperar.ts`); este arquivo só sabe pedir.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

export const DIAS_PARA_TRAS = 7;

/**
 * A data do pedido, nunca antes do que o arquivo ainda guarda. A que veio do
 * banco volta como texto, inteira: passar por `Date` cortaria os microssegundos
 * e a rodada seguinte leria de novo o último voto da anterior.
 */
export function inicioDaRecuperacao(agora: Date, desde?: string): string {
  const piso = agora.getTime() - DIAS_PARA_TRAS * 86_400_000;
  return desde && new Date(desde).getTime() > piso ? desde : new Date(piso).toISOString();
}

/** Marca o pedido, do começo e com as tentativas zeradas. Sem as duas chaves ligadas, não alcança linha nenhuma. */
export async function pedirRecuperacao(admin: SupabaseClient, org: string, agora: Date): Promise<boolean> {
  const { error } = await admin
    .from("abordagem_grupo_config")
    .update({ recuperar_votos_desde: inicioDaRecuperacao(agora), recuperar_votos_falha_desde: null, recuperar_votos_tentativas: 0 })
    .eq("organization_id", org)
    .eq("ligada", true)
    .eq("chama_sem_cadastro", true);
  if (error) logger.warn("abordagem-de-grupo: não marquei a releitura dos votos", { organization_id: org, error: error.message });
  return !error;
}
