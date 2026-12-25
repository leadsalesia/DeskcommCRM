/**
 * POST /api/v1/assistente/pedidos/[id]/desfazer — volta o que a pessoa confirmou
 * pelo assistente (PC-107). O que já foi enviado não volta; card que mudou depois
 * não é sobrescrito. Falhou: o pedido continua `feito`, com o motivo.
 */
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { COLUNAS_DO_PEDIDO } from "@/lib/assistente/servidor";
import { audit } from "@/lib/audit";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";

import { desfazer, type Desfazer } from "../../../_executar";
import { entrar, trocarEstado } from "../_comum";

export const dynamic = "force-dynamic";

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;
  const e = await entrar(ctx.params);
  if (e instanceof Response) return e;
  const { t } = e.quem;

  const pego = await trocarEstado<{ tipo: string; desfazer: Desfazer | null }>(e, "feito", { status: "desfazendo", desfeito_em: new Date().toISOString() }, "tipo, desfazer");
  if (!pego) return fail("conflict", t("Não há o que desfazer aqui."), 409, { requestId: e.requestId });

  let r: { ok: true } | { ok: false; erro: string };
  try {
    r = pego.desfazer ? await desfazer(e.admin, pego.desfazer, e.quem) : { ok: false, erro: t("Isto não dá para desfazer.") };
  } catch (erro) {
    logger.error("assistente.desfazer_falhou", { pedido_id: e.id, tipo: pego.tipo, erro: erro instanceof Error ? erro.message : String(erro) });
    r = { ok: false, erro: t("Não consegui desfazer agora. Tente de novo em um minuto.") };
  }
  const pedido = await trocarEstado(
    e,
    "desfazendo",
    r.ok ? { status: "desfeito", desfeito_em: new Date().toISOString(), erro: null } : { status: "feito", desfeito_em: null, erro: r.erro.slice(0, 500) },
    COLUNAS_DO_PEDIDO,
  );
  void audit({
    action: "assistente.pedido_desfeito",
    actorUserId: e.quem.userId,
    organizationId: e.quem.orgId,
    resourceType: "assistente_pedido",
    resourceId: e.id,
    requestId: e.requestId,
    metadata: { tipo: pego.tipo, deu_certo: r.ok },
  });
  return ok({ pedido }, { requestId: e.requestId });
}
