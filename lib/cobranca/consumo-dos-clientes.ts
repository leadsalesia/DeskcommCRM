/**
 * Migration 9067 — o consumo de tokens das empresas em plano com franquia, para
 * a aba Clientes de /admin/cobranca: usados e franquia no ciclo, e quanto passou
 * da franquia agora e no ciclo que fechou. É o número que o dono cobra à parte
 * no plano que não trava a IA.
 *
 * Só o dono da instalação lê isto (a página é de platform admin). Uma empresa
 * ilegível sai do mapa e vai para o log: não derruba a lista das outras.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

export interface ConsumoDoCliente {
  usados: number;
  franquia: number;
  excedente: number;
  excedenteAnterior: number;
}

export async function lerConsumoDosClientes(
  admin: SupabaseClient,
  orgIds: readonly string[],
): Promise<Map<string, ConsumoDoCliente>> {
  const consumo = new Map<string, ConsumoDoCliente>();
  await Promise.all(
    orgIds.map(async (org) => {
      const [usados, franquia, agora, antes] = await Promise.all([
        admin.rpc("fn_tokens_de_ia_do_ciclo", { p_org: org }),
        admin.rpc("fn_franquia_de_tokens_do_plano", { p_org: org }),
        admin.rpc("fn_excedente_de_tokens_do_ciclo", { p_org: org, p_ciclos_atras: 0 }),
        admin.rpc("fn_excedente_de_tokens_do_ciclo", { p_org: org, p_ciclos_atras: 1 }),
      ]);
      const erro = usados.error ?? franquia.error ?? agora.error ?? antes.error;
      if (erro) {
        logger.warn("cobranca.consumo_do_cliente_ilegivel", { organization_id: org, codigo: erro.code ?? null });
        return;
      }
      if (franquia.data === null) return;
      consumo.set(org, {
        usados: Number(usados.data ?? 0),
        franquia: Number(franquia.data),
        excedente: Number(agora.data ?? 0),
        excedenteAnterior: Number(antes.data ?? 0),
      });
    }),
  );
  return consumo;
}
