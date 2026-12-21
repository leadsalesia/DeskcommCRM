/**
 * GET/POST /api/v1/cron/agenda-dos-grupos — as postagens programadas nos grupos
 * (PC-092), a cada minuto (`docker/scheduler/entrypoint.sh`).
 *
 * A regra mora em `lib/channels/agenda-dos-grupos/regras.ts` e a parte com banco
 * e rede em `lib/channels/agenda-dos-grupos/envio.ts`. Esta rota só autoriza e
 * chama. Cada postagem que sai ou falha é auditada na própria organização,
 * dentro da rodada; rodada sem efeito não audita nada
 * (`tests/unit/cron-audita-so-quando-ha-efeito.test.ts`).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { rodadaDaAgenda } from "@/lib/channels/agenda-dos-grupos/envio";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }
  try {
    const resumo = await rodadaDaAgenda(createAdminClient());
    return ok(resumo, { requestId });
  } catch (e) {
    logger.error("[agenda-dos-grupos] a rodada falhou", {
      requestId,
      message: (e instanceof Error ? e.message : String(e)).slice(0, 300),
    });
    return fail("internal_error", "Não foi possível rodar a agenda dos grupos.", 500, { requestId });
  }
}

export const GET = handle;
export const POST = handle;
