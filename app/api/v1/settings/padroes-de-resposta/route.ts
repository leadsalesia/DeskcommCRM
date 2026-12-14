/**
 * GET   /api/v1/settings/padroes-de-resposta — a chave "Responder padrões pelo modelo menor" (PC-073).
 * PATCH /api/v1/settings/padroes-de-resposta — grava (só o administrador da instalação).
 *
 * Mora em `organizations.settings.padroes_no_modelo_menor` e nasce DESLIGADA
 * (ausente = desligada = o turno não lê padrão nenhum e responde tudo pelo
 * modelo do agente, como antes).
 *
 * Quem liga é o administrador da INSTALAÇÃO: a chave decide qual modelo fala
 * com o cliente, e liberar padrão é decisão com revisão e OK do dono.
 *
 * Mesma forma de `settings/ajuste-pela-conversa`: merge NÃO destrutivo do jsonb,
 * e a leitura que falhou PARA a gravação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { padroesNoModeloMenorSchema } from "@/lib/ai/padroes-de-resposta/config";
import { lerConfigDosPadroes } from "@/lib/ai/padroes-de-resposta/servidor";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_reply_patterns_settings";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const lido = await lerConfigDosPadroes(createAdminClient(), authz.org.orgId);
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
    return fail("forbidden", t("Só o administrador da instalação liga ou desliga os padrões de resposta."), 403, {
      requestId,
    });
  }

  const parsed = padroesNoModeloMenorSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const nova = parsed.data;

  const admin = createAdminClient();
  const lido = await lerConfigDosPadroes(admin, authz.org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });

  // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
  const { error } = await admin
    .from("organizations")
    .update({ settings: { ...lido.settings, padroes_no_modelo_menor: nova } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.padroes_no_modelo_menor_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { de: lido.config.ligado, para: nova.ligado },
  });

  return ok({ ...nova, pode_configurar: true }, { requestId });
}
