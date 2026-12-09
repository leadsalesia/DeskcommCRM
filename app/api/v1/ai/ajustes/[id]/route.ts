/**
 * PC-069 — PATCH /api/v1/ai/ajustes/:id: desligar, religar ou marcar um ajuste
 * como incorporado ao texto do agente.
 *
 * Ajuste não se apaga (a tabela nem dá DELETE ao servidor): desligado sai do
 * prompt na resposta seguinte e pode voltar; incorporado sai do prompt porque
 * virou texto de uma versão do agente, e fica como histórico.
 *
 * Religar passa pela MESMA conta do teto da criação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { z } from "zod";

import { podeAjustarAIA } from "@/lib/ai/ajustes-pela-conversa/permissao";
import {
  COLUNAS_DO_AJUSTE,
  TABELA_DE_AJUSTES,
  ajustesAtivosDaOrg,
  lerConfigDaOrg,
  type AjusteDaTela,
} from "@/lib/ai/ajustes-pela-conversa/servidor";
import { cabeMaisUmAjuste } from "@/lib/ai/ajustes-pela-conversa/teto";
import {
  ESTADOS_DO_AJUSTE,
  TETO_DE_AJUSTES_ATIVOS_POR_AGENTE,
} from "@/lib/ai/ajustes-pela-conversa/vocabulario";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_ajustes_pela_conversa";
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const patchSchema = z.strictObject({
  estado: z.enum(ESTADOS_DO_AJUSTE),
  /** Só com `incorporado`: o número da versão do agente que passou a trazer o ajuste. */
  versao: z.number().int().positive().optional(),
});

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, ctx: Ctx): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const { id } = await ctx.params;
  if (!UUID_RX.test(id)) {
    return fail("invalid_request", "id inválido.", 400, { requestId });
  }

  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);

  const admin = createAdminClient();
  const lido = await lerConfigDaOrg(admin, org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });
  if (!podeAjustarAIA(user, org.role, lido.config)) {
    return fail("forbidden", t("Você não pode ajustar a IA nesta empresa."), 403, { requestId });
  }

  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const { estado, versao } = parsed.data;

  const { data: atualData, error: atualErr } = await admin
    .from(TABELA_DE_AJUSTES)
    .select("id, agent_id, estado")
    .eq("id", id)
    .eq("organization_id", org.orgId)
    .maybeSingle();
  if (atualErr) return fail("internal_error", atualErr.message, 500, { requestId });
  const atual = atualData as { id: string; agent_id: string | null; estado: string } | null;
  if (!atual) return fail("not_found", t("Ajuste não encontrado nesta empresa."), 404, { requestId });

  if (estado === "ativo" && atual.estado !== "ativo") {
    const ativos = await ajustesAtivosDaOrg(admin, org.orgId);
    if (!ativos.ok) return fail("internal_error", ativos.mensagem, 500, { requestId });
    if (!cabeMaisUmAjuste(ativos.ativos, atual.agent_id)) {
      return fail(
        "ajustes_no_teto",
        t("Esta IA já tem o máximo de ajustes ativos. Desligue um ajuste antes de criar outro."),
        409,
        { requestId, details: { teto: TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } },
      );
    }
  }

  const { data: gravado, error: updErr } = await admin
    .from(TABELA_DE_AJUSTES)
    .update({ estado, incorporado_na_versao: estado === "incorporado" ? (versao ?? null) : null })
    .eq("id", id)
    .eq("organization_id", org.orgId)
    .select(COLUNAS_DO_AJUSTE)
    .single();
  if (updErr || !gravado) {
    return fail("internal_error", updErr?.message ?? t("Não consegui salvar."), 500, { requestId });
  }

  void audit({
    action: "ai.ajuste_pela_conversa_estado_alterado",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: RECURSO,
    resourceId: id,
    requestId,
    metadata: { de: atual.estado, para: estado, agent_id: atual.agent_id },
  });

  return ok(gravado as unknown as AjusteDaTela, { requestId });
}
