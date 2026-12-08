/**
 * GET   /api/v1/settings/cliente-que-volta — a chave "cliente que volta não abre card novo" (PC-068).
 * PATCH /api/v1/settings/cliente-que-volta — grava (manager+).
 *
 * Mora em `organizations.settings.cliente_que_volta` e nasce DESLIGADA (ausente =
 * desligada = quem volta a escrever sem card aberto ganha card novo no funil de
 * entrada, como antes). Ligada, quem já tem história com a empresa não ganha
 * card novo e a IA não responde. Regra em `lib/leads/cliente-que-volta.ts`.
 *
 * Mesma forma de `settings/assinatura`: merge NÃO destrutivo do jsonb, e a
 * leitura que falhou PARA a gravação (tratá-la como `{}` regravaria o settings
 * inteiro só com esta chave).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { clienteQueVoltaSchema, configClienteQueVolta } from "@/lib/leads/cliente-que-volta-config";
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

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "returning_contact_settings" });
  if (!authz.ok) return authz.response;

  const lido = await lerSettings(authz.org.orgId);
  if ("error" in lido) return fail("internal_error", lido.error?.message ?? "", 500, { requestId });
  return ok(configClienteQueVolta(lido.settings), { requestId });
}

export async function PATCH(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "returning_contact_settings" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);

  const parsed = clienteQueVoltaSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  // Sem repetidos: a lista é comparada sem maiúsculas, e "A" e "a" são o mesmo motivo.
  const vistos = new Set<string>();
  const nova = {
    ligado: parsed.data.ligado,
    motivos_que_voltam_a_entrada: parsed.data.motivos_que_voltam_a_entrada.filter((m) => {
      const k = m.toLocaleLowerCase("pt-BR");
      if (vistos.has(k)) return false;
      vistos.add(k);
      return true;
    }),
  };

  const lido = await lerSettings(authz.org.orgId);
  if ("error" in lido) return fail("internal_error", lido.error?.message ?? "", 500, { requestId });

  // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
  const { error } = await createAdminClient()
    .from("organizations")
    .update({ settings: { ...lido.settings, cliente_que_volta: nova } })
    .eq("id", authz.org.orgId);
  if (error) return fail("internal_error", error.message, 500, { requestId });

  void audit({
    action: "settings.cliente_que_volta_atualizado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    // Liga/desliga e a lista são o que se cruza com a contagem de cards na entrada.
    metadata: { ligado: nova.ligado, motivos: nova.motivos_que_voltam_a_entrada.length },
  });

  return ok(nova, { requestId });
}
