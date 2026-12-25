/**
 * PATCH /api/v1/admin/assistente/pedidos/[id] — quem administra a instalação
 * responde o pedido sob medida que um escritório mandou pelo assistente do CRM
 * (PC-107). A resposta aparece para a pessoa, na conversa dela. Responder de
 * novo troca o texto.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  falhaDaEscritaDePlatformAdmin,
  requirePlatformAdminEscrita,
  type PlatformAdminContext,
} from "@/lib/auth/requirePlatformAdmin";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

const corpoSchema = z.strictObject({ resposta: z.string().trim().min(1).max(2000) });

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  let adminCtx: PlatformAdminContext;
  try {
    adminCtx = await requirePlatformAdminEscrita();
  } catch (err) {
    return falhaDaEscritaDePlatformAdmin(err, requestId);
  }
  const { id } = await params;
  const corpo = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success) return fail("not_found", "Pedido não encontrado", 404, { requestId });
  if (!corpo.success) return fail("validation_failed", "Escreva a resposta, em até 2.000 letras.", 400, { requestId });

  const { data, error } = await createAdminClient()
    .from("assistente_pedidos")
    .update({ status: "respondido", resposta: corpo.data.resposta, respondido_em: new Date().toISOString() })
    .eq("id", id)
    .in("status", ["enviado", "respondido"])
    .select("id, organization_id")
    .maybeSingle();
  if (error) return fail("internal_error", "Não foi possível guardar a resposta", 500, { requestId });
  if (!data) return fail("not_found", "Pedido não encontrado", 404, { requestId });

  void audit({
    action: "assistente.pedido_ao_time_respondido",
    actorUserId: adminCtx.user.id,
    actingAsPlatformAdmin: true,
    organizationId: (data as { organization_id: string }).organization_id,
    bypassedRls: true,
    resourceType: "assistente_pedido",
    resourceId: id,
    requestId,
  });
  return ok({ id }, { requestId });
}
