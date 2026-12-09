/**
 * GET   /api/v1/settings/ajuste-pela-conversa — a chave "ajustar a IA pela conversa" (PC-069).
 * PATCH /api/v1/settings/ajuste-pela-conversa — grava (só o administrador da instalação).
 *
 * Mora em `organizations.settings.ajuste_pela_conversa` e nasce DESLIGADA
 * (ausente = desligada = a mensagem da IA não tem a ação "Ajustar a IA" e o
 * turno não lê ajuste nenhum).
 *
 * Quem liga é o administrador da INSTALAÇÃO, e não o da empresa: a chave decide
 * se a fala da IA pode ser mudada na hora, sem rascunho nem publicação, e
 * `admin_do_escritorio` decide se o administrador da empresa também pode. Uma
 * chave que o próprio beneficiário liga não seria trava.
 *
 * Mesma forma de `settings/cliente-que-volta`: merge NÃO destrutivo do jsonb, e
 * a leitura que falhou PARA a gravação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ajustePelaConversaSchema } from "@/lib/ai/ajustes-pela-conversa/config";
import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { lerConfigDaOrg } from "@/lib/ai/ajustes-pela-conversa/servidor";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_adjustment_settings";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const lido = await lerConfigDaOrg(createAdminClient(), authz.org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });
  return ok({ ...lido.config, pode_configurar: ehAdminDaInstalacao(authz.user) }, { requestId });
}

export async function PATCH(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!ehAdminDaInstalacao(authz.user)) {
    return fail("forbidden", t("Só o administrador da instalação liga ou desliga o ajuste da IA pela conversa."), 403, {
      requestId,
    });
  }

  const parsed = ajustePelaConversaSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const nova = parsed.data;

  const admin = createAdminClient();
  const lido = await lerConfigDaOrg(admin, authz.org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });

  // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
  const { error } = await admin
    .from("organizations")
    .update({ settings: { ...lido.settings, ajuste_pela_conversa: nova } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.ajuste_pela_conversa_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { ligado: nova.ligado, admin_do_escritorio: nova.admin_do_escritorio },
  });

  return ok({ ...nova, pode_configurar: true }, { requestId });
}
