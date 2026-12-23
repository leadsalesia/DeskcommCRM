/**
 * GET/POST /api/v1/cron/conferir-entrega — pergunta ao canal se a mensagem que
 * ele aceitou saiu de verdade (PC-101). A regra inteira mora em
 * `lib/channels/conferir-entrega.ts`; aqui é só a borda.
 *
 * Minuto a minuto: quem atende precisa saber da falha enquanto a conversa está
 * quente. Barato para quem não usa canal que responde: uma leitura das conexões.
 *
 * Auth: mesmo contrato dos demais crons (Bearer INTERNAL_CRON_SECRET|
 * INTERNAL_SECRET, fail-closed).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { conferirEntregas, type ResultadoDaConferencia } from "@/lib/channels/conferir-entrega";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  let resultado: ResultadoDaConferencia;
  try {
    resultado = await conferirEntregas(createAdminClient(), new Date(), requestId);
  } catch (err) {
    logger.error("[conferir-entrega] falhou", { error: err instanceof Error ? err.message : String(err), requestId });
    return fail("internal_error", "Failed to check deliveries.", 500, { requestId });
  }

  // Rodada que não marcou nada não é mutação e não ocupa linha de auditoria.
  if (resultado.falhas > 0) {
    void audit({
      action: "message.delivery_check_run",
      organizationId: null,
      bypassedRls: true,
      metadata: { ...resultado },
      requestId,
    });
  }
  return ok(resultado, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
