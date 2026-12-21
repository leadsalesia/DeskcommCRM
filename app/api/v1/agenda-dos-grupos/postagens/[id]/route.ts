/**
 * DELETE /api/v1/agenda-dos-grupos/postagens/[id] — cancela uma postagem
 * programada. Com `?serie=1`, cancela todas as ainda programadas da mesma série
 * (as repetições e os outros grupos do mesmo pedido).
 *
 * PC-092. Gerente ou administrador; a organização vem da sessão. Só o que ainda
 * está `agendada` muda: o que já saiu ou falhou fica como está (histórico).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "agenda_grupos_postagens";

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const parsed = z.string().uuid().safeParse((await ctx.params).id);
  if (!parsed.success) return fail("validation_error", "id inválido", 400, { requestId });
  const postagemId = parsed.data;
  const org = authz.org.orgId;
  const admin = createAdminClient();

  const { data: alvo } = await admin
    .from(RECURSO)
    .select("id, serie_id")
    .eq("organization_id", org)
    .eq("id", postagemId)
    .maybeSingle();
  if (!alvo) return fail("not_found", "Postagem não encontrada.", 404, { requestId });
  const serie = req.nextUrl.searchParams.get("serie") === "1" ? (alvo as { serie_id: string | null }).serie_id : null;

  let consulta = admin.from(RECURSO).update({ status: "cancelada" }).eq("organization_id", org).eq("status", "agendada");
  consulta = serie ? consulta.eq("serie_id", serie) : consulta.eq("id", postagemId);
  const { data, error } = await consulta.select("id");
  if (error) return fail("internal_error", "Não foi possível cancelar.", 500, { requestId });
  const canceladas = data?.length ?? 0;

  if (canceladas > 0) {
    void audit({
      action: "grupo.agenda_cancelada",
      actorUserId: authz.user.id,
      organizationId: org,
      resourceType: RECURSO,
      resourceId: postagemId,
      requestId,
      metadata: { canceladas, serie: !!serie },
    });
  }
  return ok({ canceladas }, { requestId });
}
