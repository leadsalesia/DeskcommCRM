/**
 * POST /api/v1/admin/cobranca/creditos-ia/pacotes — o dono da instalação cria um
 * pacote de crédito de IA (PC-051). Pacote é da INSTALAÇÃO (sem
 * `organization_id`): preço em centavos de real e quanto de IA libera em
 * centavos de dólar. Escrita de platform admin (scope full + MFA); 404 com a
 * chave `cobranca` desligada. Sem pacote ativo, ninguém vê a compra.
 */
import { type NextRequest } from "next/server";
import { randomUUID } from "node:crypto";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  falhaDaEscritaDePlatformAdmin,
  requirePlatformAdminEscrita,
  type PlatformAdminContext,
} from "@/lib/auth/requirePlatformAdmin";
import { COLUNAS_DO_PACOTE } from "@/lib/cobranca/credito-ia";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { moduloLigado } from "@/lib/instalacao/modulos";
import { novoPacoteDeCreditoSchema } from "@/lib/schemas/cobranca-plano";
import { createAdminClient } from "@/lib/supabase/admin";

export async function POST(req: NextRequest) {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();

  let adminCtx: PlatformAdminContext;
  try {
    adminCtx = await requirePlatformAdminEscrita();
  } catch (err) {
    return falhaDaEscritaDePlatformAdmin(err, requestId);
  }

  const admin = createAdminClient();
  if (!(await moduloLigado(admin, "cobranca"))) return fail("not_found", "Not found", 404, { requestId });

  const corpo = novoPacoteDeCreditoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_failed", "Pacote inválido", 400, { requestId, details: corpo.error.flatten() });
  }

  // O plano dono precisa existir e medir a IA na mesma unidade do pacote: um
  // pacote em tokens num plano em dólar nunca apareceria para ninguém.
  if (corpo.data.plano_id) {
    const { data: plano, error: erroDoPlano } = await admin
      .from("cobranca_planos")
      .select("franquia_tokens")
      .eq("id", corpo.data.plano_id)
      .maybeSingle();
    if (erroDoPlano) return fail("internal_error", "Não foi possível ler o plano", 500, { requestId });
    if (!plano) return fail("validation_failed", "Plano não encontrado", 400, { requestId });
    if ((plano.franquia_tokens !== null) !== ((corpo.data.tokens ?? null) !== null)) {
      return fail(
        "validation_failed",
        plano.franquia_tokens === null
          ? "Este plano ainda não tem franquia em tokens. Preencha a franquia antes de criar o pacote."
          : "Este plano é em tokens: informe quantos tokens o pacote libera.",
        400,
        { requestId },
      );
    }
  }

  const { data: pacote, error } = await admin
    .from("cobranca_pacotes_credito_ia")
    .insert(corpo.data)
    .select(COLUNAS_DO_PACOTE)
    .single();
  if (error || !pacote) return fail("internal_error", "Não foi possível salvar o pacote", 500, { requestId });

  void audit({
    action: "cobranca.credito_ia_pacote_salvo",
    actorUserId: adminCtx.user.id,
    actingAsPlatformAdmin: true,
    bypassedRls: true,
    resourceType: "cobranca_pacote_credito_ia",
    resourceId: (pacote as { id: string }).id,
    requestId,
    metadata: { criado: true, ...corpo.data },
  });
  return ok(pacote, { status: 201, requestId });
}
