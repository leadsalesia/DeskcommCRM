/**
 * GET   /api/v1/settings/assistente-interno — a chave do assistente do CRM nesta empresa (PC-107).
 * PATCH /api/v1/settings/assistente-interno — grava (só o administrador da instalação).
 *
 * Mora em `organizations.settings.assistente_interno` e nasce DESLIGADA. Mesma
 * forma de `settings/gasto-fora-do-atendimento`: merge do jsonb, e a leitura que
 * falhou PARA a gravação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { fail, ok } from "@/lib/api/wrappers";
import { assistenteInternoSchema, configDoAssistente } from "@/lib/assistente/config";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "assistente_interno_settings";

async function lerSettings(orgId: string): Promise<{ settings: Record<string, unknown> } | { erro: string }> {
  const { data, error } = await createAdminClient().from("organizations").select("settings").eq("id", orgId).maybeSingle();
  if (error) return { erro: error.message };
  return { settings: (data as { settings?: Record<string, unknown> | null } | null)?.settings ?? {} };
}

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const lido = await lerSettings(authz.org.orgId);
  if ("erro" in lido) return fail("internal_error", lido.erro, 500, { requestId });
  return ok({ ...configDoAssistente(lido.settings), pode_configurar: ehAdminDaInstalacao(authz.user) }, { requestId });
}

export async function PATCH(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!ehAdminDaInstalacao(authz.user)) {
    return fail("forbidden", t("Só o administrador da instalação liga ou desliga o assistente."), 403, { requestId });
  }
  const parsed = assistenteInternoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail("validation_failed", t("Dados inválidos."), 422, { requestId });

  const lido = await lerSettings(authz.org.orgId);
  if ("erro" in lido) return fail("internal_error", lido.erro, 500, { requestId });
  const { error } = await createAdminClient()
    .from("organizations")
    .update({ settings: { ...lido.settings, assistente_interno: parsed.data } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.assistente_interno_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { de: configDoAssistente(lido.settings).ligado, para: parsed.data.ligado },
  });
  return ok({ ...parsed.data, pode_configurar: true }, { requestId });
}
