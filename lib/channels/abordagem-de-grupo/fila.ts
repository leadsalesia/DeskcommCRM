/**
 * A PORTA DA FILA DA ABORDAGEM DE GRUPO: põe uma pessoa (pelo hash do
 * telefone) na fila de quem a IA vai chamar. Uma porta só para todos os
 * gatilhos — o voto na enquete (PC-086) e a resposta ou a reação a uma
 * postagem da agenda dos grupos (PC-092) —, para que as regras de quem entra
 * e de quem volta sejam as mesmas em todos.
 *
 * - Nova: entra pendente, com o 1º toque daqui a `ATRASO_DO_PRIMEIRO_TOQUE_S`.
 * - Já existia e parou ANTES de qualquer toque, por "não" na enquete ou por ter
 *   saído do grupo: volta à fila. Quem já recebeu toque, ou parou por ser
 *   contato, ignorado ou bloqueado, não volta.
 *
 * Devolve quantas entraram (ou voltaram), ou `null` se a escrita falhou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { ATRASO_DO_PRIMEIRO_TOQUE_S } from "./entrada";

export interface PedidoDeFila {
  org: string;
  sessaoId: string;
  grupo: string;
  telefone: string;
  hash: string;
  agora: Date;
}

export async function enfileirarNaAbordagem(admin: SupabaseClient, p: PedidoDeFila): Promise<number | null> {
  const quando = new Date(p.agora.getTime() + ATRASO_DO_PRIMEIRO_TOQUE_S * 1000).toISOString();
  const { data: inseridas, error } = await admin
    .from("abordagens_de_grupo")
    .upsert(
      {
        organization_id: p.org,
        telefone_hash: p.hash,
        telefone: p.telefone,
        group_chat_id: p.grupo,
        observado_por: p.sessaoId,
        estado: "pendente",
        proximo_toque_em: quando,
      },
      { onConflict: "organization_id,telefone_hash", ignoreDuplicates: true },
    )
    .select("id");
  if (error) {
    logger.warn("abordagem-de-grupo: não gravei na fila", { organization_id: p.org, error: error.message });
    return null;
  }
  let novas = inseridas?.length ?? 0;

  if (novas === 0) {
    const { data: paradas } = await admin
      .from("abordagens_de_grupo")
      .select("id, motivo")
      .eq("organization_id", p.org)
      .eq("telefone_hash", p.hash)
      .eq("estado", "descartada")
      .eq("toques", 0);
    for (const parada of (paradas ?? []) as Array<{ id: string; motivo: string | null }>) {
      if (parada.motivo !== null && parada.motivo !== "saiu_do_grupo") continue;
      const { error: erroVolta } = await admin
        .from("abordagens_de_grupo")
        .update({
          estado: "pendente",
          motivo: null,
          telefone: p.telefone,
          group_chat_id: p.grupo,
          observado_por: p.sessaoId,
          proximo_toque_em: quando,
        })
        .eq("organization_id", p.org)
        .eq("id", parada.id)
        .eq("estado", "descartada");
      if (!erroVolta) novas += 1;
    }
  }
  return novas;
}
