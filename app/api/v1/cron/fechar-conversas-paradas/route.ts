/**
 * GET/POST /api/v1/cron/fechar-conversas-paradas — fecha a conversa que ficou N
 * dias sem nenhuma mensagem (PC-097), nas organizações que ligaram a chave em
 * Configurações › Atendimento (`settings.conversa_parada`).
 *
 * NÃO tem regra própria: quais podem fechar, e o fechamento pelo mesmo caminho do
 * botão Fechar, moram no banco (`fn_fechar_conversas_paradas`, migration 9063).
 * Nada é enviado ao cliente e nada é apagado; a conversa reabre quando ele
 * escreve. Organização sem a chave: nada acontece.
 *
 * De hora em hora, e no máximo `POR_RODADA` por organização: o primeiro dia de
 * uma caixa antiga tem centenas para fechar, e cada fechamento avisa as telas
 * abertas. O que sobrar entra na rodada seguinte.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed). A auditoria é UMA LINHA POR CONVERSA, gravada pela
 * própria função do banco na mesma transação do fechamento
 * (`conversation.closed_by_inactivity`): é por ela que se acha, e se reabre, o que
 * a rotina fechou. Rodada vazia não grava nada.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { configConversaParada } from "@/lib/atendimento/conversa-parada";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { logger } from "@/lib/logger";
import { lerTextosAutomaticos } from "@/lib/messaging/textos-automaticos";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/** Teto por organização em cada rodada. */
const POR_RODADA = 100;

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("organizations")
    .select("id, settings")
    .eq("settings->conversa_parada->>ligado", "true");
  if (error) {
    logger.error("[fechar-conversas-paradas] leitura das organizações falhou", { error: error.message, requestId });
    return fail("internal_error", "Failed to query organizations.", 500, { requestId });
  }

  let fechadas = 0;
  let falhas = 0;
  let organizacoes = 0;
  for (const org of (data ?? []) as Array<{ id: string; settings: unknown }>) {
    const config = configConversaParada(org.settings);
    if (!config.ligado) continue;
    organizacoes++;
    try {
      // A saudação automática do celular não é resposta. Se a lista não puder ser
      // lida, a organização fica para a próxima hora: fechar sem ela esconderia
      // cliente sem resposta.
      const automaticos = [...(await lerTextosAutomaticos(admin, org.id, new Date()))];
      const r = await admin.rpc("fn_fechar_conversas_paradas", {
        p_org: org.id,
        p_dias: config.dias,
        p_automaticos: automaticos,
        p_limite: POR_RODADA,
        p_request_id: requestId,
      });
      if (r.error) throw new Error(r.error.message);
      fechadas += ((r.data ?? []) as unknown[]).length;
    } catch (err) {
      // Uma organização que falha não pode impedir as outras.
      falhas++;
      logger.error("[fechar-conversas-paradas] fechamento falhou", {
        organization_id: org.id,
        error: err instanceof Error ? err.message : String(err),
        requestId,
      });
    }
  }

  return ok({ organizacoes, fechadas, falhas }, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
