/**
 * GET/PUT /api/v1/agenda-dos-grupos/config — a configuração da agenda dos
 * grupos da organização (PC-092): a chave (desligada de fábrica), o ritmo por
 * grupo (até N postagens por dia ou por semana), a janela e os dias.
 *
 * Só admin. A organização vem da sessão, nunca do corpo. Desligar não apaga
 * nada: as postagens programadas esperam (e as que passarem do horário não saem
 * atrasadas — ver `lib/channels/agenda-dos-grupos/envio.ts`).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { configSchema, lerConfig } from "@/lib/channels/agenda-dos-grupos/regras";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "agenda_grupos_config";

export async function GET(): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const { data, error } = await createAdminClient()
    .from("agenda_grupos_config")
    .select("*")
    .eq("organization_id", authz.org.orgId)
    .maybeSingle();
  if (error) return fail("internal_error", "Não foi possível ler a agenda dos grupos.", 500, { requestId });
  return ok({ config: lerConfig(data) }, { requestId });
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;

  const corpo = configSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_failed", "Configuração inválida.", 400, { requestId, details: corpo.error.flatten() });
  }
  const c = corpo.data;
  const org = authz.org.orgId;
  const { error } = await createAdminClient()
    .from("agenda_grupos_config")
    .upsert(
      {
        organization_id: org,
        ligada: c.ligada,
        ritmo_unidade: c.ritmo_unidade,
        ritmo_maximo: c.ritmo_maximo,
        janela_inicio: c.janela_inicio,
        janela_fim: c.janela_fim,
        dias: [...new Set(c.dias)].sort((a, b) => a - b),
        gatilho_resposta: c.gatilho_resposta,
        gatilho_reacao: c.gatilho_reacao,
      },
      { onConflict: "organization_id" },
    );
  if (error) return fail("internal_error", "Não foi possível salvar a agenda dos grupos.", 500, { requestId });

  void audit({
    action: "grupo.agenda_config_salva",
    actorUserId: authz.user.id,
    organizationId: org,
    resourceType: RECURSO,
    resourceId: authz.org.orgId,
    requestId,
    metadata: { ligada: c.ligada, ritmo_unidade: c.ritmo_unidade, ritmo_maximo: c.ritmo_maximo, gatilho_resposta: c.gatilho_resposta, gatilho_reacao: c.gatilho_reacao },
  });
  return ok({ salvo: true }, { requestId });
}
