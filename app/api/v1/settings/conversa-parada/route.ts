/**
 * GET   /api/v1/settings/conversa-parada — a chave "fechar sozinha a conversa parada" (PC-097).
 * PATCH /api/v1/settings/conversa-parada — grava (manager+).
 *
 * Mora em `organizations.settings.conversa_parada` (`{ ligado, dias }`) e nasce
 * DESLIGADA. O GET diz também quantas conversas fechariam HOJE com o prazo
 * gravado (ou com `?dias=`): quem liga precisa ver o tamanho antes, e não depois.
 * Regra em `fn_conversas_paradas` (migration 9063).
 *
 * Mesma forma de `settings/funil-por-etapa`: merge NÃO destrutivo do jsonb, e a
 * leitura que falhou PARA a gravação.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { configConversaParada, conversaParadaSchema } from "@/lib/atendimento/conversa-parada";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { lerTextosAutomaticos } from "@/lib/messaging/textos-automaticos";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

async function lerSettings(orgId: string) {
  const { data, error } = await createAdminClient()
    .from("organizations")
    .select("settings")
    .eq("id", orgId)
    .maybeSingle();
  if (error) return { error };
  return {
    settings: ((data as { settings?: Record<string, unknown> | null } | null)?.settings ??
      {}) as Record<string, unknown>,
  };
}

/** Quantas fechariam agora. `null` = não deu para contar, e nunca zero inventado. */
async function quantasFechariam(orgId: string, dias: number): Promise<number | null> {
  try {
    const admin = createAdminClient();
    const automaticos = [...(await lerTextosAutomaticos(admin, orgId, new Date()))];
    // Quem conta é o banco: contar as linhas devolvidas pararia no teto do
    // PostgREST. Sem `head`, de propósito — ele manda os argumentos na URL, e a
    // lista é texto de mensagem.
    const { count, error } = await admin
      .rpc("fn_conversas_paradas", { p_org: orgId, p_dias: dias, p_automaticos: automaticos }, { count: "exact" })
      .limit(1);
    return error ? null : count;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "idle_conversation_settings" });
  if (!authz.ok) return authz.response;

  const lido = await lerSettings(authz.org.orgId);
  if ("error" in lido) return fail("internal_error", lido.error?.message ?? "", 500, { requestId });
  const config = configConversaParada(lido.settings);
  const pedido = conversaParadaSchema.shape.dias.safeParse(Number(req.nextUrl.searchParams.get("dias")));
  const fechariam_hoje = await quantasFechariam(authz.org.orgId, pedido.success ? pedido.data : config.dias);
  return ok({ ...config, fechariam_hoje }, { requestId });
}

export async function PATCH(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "idle_conversation_settings" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);

  const parsed = conversaParadaSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const nova = parsed.data;

  const lido = await lerSettings(authz.org.orgId);
  if ("error" in lido) return fail("internal_error", lido.error?.message ?? "", 500, { requestId });

  // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
  const { error } = await createAdminClient()
    .from("organizations")
    .update({ settings: { ...lido.settings, conversa_parada: nova } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.conversa_parada_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { ligado: nova.ligado, dias: nova.dias },
  });

  return ok(nova, { requestId });
}
