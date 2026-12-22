/**
 * GET/POST /api/v1/cron/fechar-conversas-paradas — fecha a conversa que ficou N
 * dias sem nenhuma mensagem (PC-097), nas organizações que ligaram a chave em
 * Configurações › Atendimento (`settings.conversa_parada`).
 *
 * NÃO tem regra própria: quais podem fechar, e o fechamento pelo mesmo caminho do
 * botão Fechar, moram no banco (`fn_fechar_conversas_paradas`, migration 9061).
 * Nada é enviado ao cliente e nada é apagado; a conversa reabre quando ele
 * escreve. Organização sem a chave: nada acontece.
 *
 * De hora em hora, e no máximo `POR_RODADA` por organização: o primeiro dia de
 * uma caixa antiga tem centenas para fechar, e cada fechamento avisa as telas
 * abertas. O que sobrar entra na rodada seguinte.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed). Audita uma linha POR CONVERSA fechada — é por ela
 * que se sabe o que a rotina fechou, e que se reabre se for preciso. Rodada vazia
 * não audita (`tests/unit/cron-audita-so-quando-ha-efeito.test.ts`).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { configConversaParada } from "@/lib/atendimento/conversa-parada";
import { audit } from "@/lib/audit";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/** Teto por organização em cada rodada. */
const POR_RODADA = 100;
/** Linhas de auditoria gravadas ao mesmo tempo. */
const AUDITORIAS_JUNTAS = 10;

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
    const r = await admin.rpc("fn_fechar_conversas_paradas", {
      p_org: org.id,
      p_dias: config.dias,
      p_limite: POR_RODADA,
    });
    if (r.error) {
      // Uma organização que falha não pode impedir as outras.
      falhas++;
      logger.error("[fechar-conversas-paradas] fechamento falhou", {
        organization_id: org.id,
        error: r.error.message,
        requestId,
      });
      continue;
    }
    const ids = ((r.data ?? []) as Array<{ conversation_id: string }>).map((l) => l.conversation_id);
    if (ids.length > 0) {
      fechadas += ids.length;
      for (let i = 0; i < ids.length; i += AUDITORIAS_JUNTAS) {
        await Promise.all(
          ids.slice(i, i + AUDITORIAS_JUNTAS).map((id) =>
            audit({
              action: "conversation.closed_by_inactivity",
              organizationId: org.id,
              resourceType: "conversation",
              resourceId: id,
              bypassedRls: true,
              metadata: { dias: config.dias },
              requestId,
            }),
          ),
        );
      }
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
