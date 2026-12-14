/**
 * GET/POST /api/v1/cron/abordagem-de-grupo — a abordagem de quem entrou num
 * grupo observado (PC-076), a cada minuto (`docker/scheduler/entrypoint.sh`).
 *
 * A regra mora em `lib/channels/abordagem-de-grupo/regras.ts` e a parte com banco e rede
 * em `lib/channels/abordagem-de-grupo/envio.ts`. Esta rota só autoriza e chama:
 *
 *  - só organização ATIVA com a chave ligada e a configuração pronta entra;
 *  - no máximo UMA pessoa por organização por rodada, dentro da janela dela e
 *    com o espaço mínimo entre envios cumprido;
 *  - cada toque que sai (ou falha) é auditado na própria organização, dentro
 *    da rodada; rodada sem envio não audita nada
 *    (`tests/unit/cron-audita-so-quando-ha-efeito.test.ts`).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { rodadaDaAbordagem } from "@/lib/channels/abordagem-de-grupo/envio";
import { fail, ok } from "@/lib/api/wrappers";
import { autorizaCron } from "@/lib/auth/cron-auth";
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
    const resumo = await rodadaDaAbordagem(createAdminClient());
    return ok(resumo, { requestId });
  } catch (e) {
    logger.error("[abordagem-de-grupo] a rodada falhou", {
      requestId,
      message: (e instanceof Error ? e.message : String(e)).slice(0, 300),
    });
    return fail("internal_error", "Não foi possível rodar a abordagem.", 500, { requestId });
  }
}

export const GET = handle;
export const POST = handle;
