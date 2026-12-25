/**
 * GET   /api/v1/settings/gasto-fora-do-atendimento — a chave "Só a agência gasta IA fora do atendimento" (PC-104).
 * PATCH /api/v1/settings/gasto-fora-do-atendimento — grava (só o administrador da instalação).
 *
 * Mora em `organizations.settings.gasto_de_ia_so_da_agencia` e nasce DESLIGADA.
 * Só o administrador da INSTALAÇÃO liga: é ele quem paga o crédito que ela
 * guarda, e uma trava que o próprio travado desliga não trava nada.
 *
 * Mesma forma de `settings/padroes-de-resposta`: merge NÃO destrutivo do jsonb,
 * e a leitura que falhou PARA a gravação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { gastoSoDaAgenciaSchema } from "@/lib/ai/gasto-fora-do-atendimento/config";
import { lerConfigDoGasto } from "@/lib/ai/gasto-fora-do-atendimento/servidor";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_spend_guard_settings";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const lido = await lerConfigDoGasto(createAdminClient(), authz.org.orgId);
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
    return fail("forbidden", t("Só o administrador da instalação liga ou desliga esta trava."), 403, { requestId });
  }

  const parsed = gastoSoDaAgenciaSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const nova = parsed.data;

  const admin = createAdminClient();
  const lido = await lerConfigDoGasto(admin, authz.org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });

  // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
  const { error } = await admin
    .from("organizations")
    .update({ settings: { ...lido.settings, gasto_de_ia_so_da_agencia: nova } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.gasto_de_ia_so_da_agencia_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { de: lido.config.ligado, para: nova.ligado },
  });

  return ok({ ...nova, pode_configurar: true }, { requestId });
}
