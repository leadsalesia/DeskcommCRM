/**
 * PC-073 — PATCH /api/v1/ai/padroes/:id: mudar o texto OU o estado de um padrão.
 *
 * - `{ texto }`: grava o texto novo, sobe a versão e devolve o padrão a
 *   RASCUNHO — o que foi aprovado é o texto, e texto novo não responde a
 *   ninguém antes de passar de novo pela observação.
 * - `{ estado }`: rascunho → observação → liberado; qualquer estado → suspenso
 *   (o botão de emergência, vale na resposta seguinte); suspenso → liberado de
 *   volta. Liberar direto do rascunho é recusado.
 *
 * Padrão não se apaga (a tabela nem dá DELETE ao servidor): se suspende.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import {
  COLUNAS_DO_PADRAO,
  TABELA_DE_PADROES,
  agenteDaEmpresa,
  contarLiberados,
  editarPadraoSchema,
  transicaoPermitida,
  type PadraoDaTela,
} from "@/lib/ai/padroes-de-resposta/servidor";
import { TETO_DE_LIBERADOS } from "@/lib/ai/padroes-de-resposta/vocabulario";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_padroes_de_resposta";
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, ctx: Ctx): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const { id } = await ctx.params;

  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);
  if (!UUID_RX.test(id)) return fail("invalid_request", t("Padrão não encontrado nesta empresa."), 400, { requestId });
  if (!ehAdminDaInstalacao(user)) {
    return fail("forbidden", t("Só o administrador da instalação cria ou muda padrões de resposta."), 403, {
      requestId,
    });
  }

  const parsed = editarPadraoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }

  const admin = createAdminClient();
  const { data: atualData, error: atualErr } = await admin
    .from(TABELA_DE_PADROES)
    .select("id, codigo, estado, versao, agent_id")
    .eq("id", id)
    .eq("organization_id", org.orgId)
    .maybeSingle();
  if (atualErr) return fail("internal_error", atualErr.message, 500, { requestId });
  const atual = atualData as { id: string; codigo: string; estado: string; versao: number; agent_id: string | null } | null;
  if (!atual) return fail("not_found", t("Padrão não encontrado nesta empresa."), 404, { requestId });

  if ("estado" in parsed.data) {
    const para = parsed.data.estado;
    if (!transicaoPermitida(atual.estado, para)) {
      return fail(
        "transicao_invalida",
        t("Esta mudança de estado não é permitida. Para liberar, o padrão passa antes pela observação."),
        409,
        { requestId, details: { de: atual.estado, para } },
      );
    }
    if (para === "liberado") {
      const liberados = await contarLiberados(admin, org.orgId);
      if (!liberados.ok) return fail("internal_error", liberados.mensagem, 500, { requestId });
      if (liberados.n >= TETO_DE_LIBERADOS) {
        return fail(
          "padroes_no_teto",
          t("Esta empresa já tem o máximo de padrões liberados. Suspenda um antes de liberar outro."),
          409,
          { requestId, details: { teto: TETO_DE_LIBERADOS } },
        );
      }
    }
    // Só muda se o padrão ainda é o que foi lido: uma edição de texto no meio
    // (que sobe a versão e o devolve a rascunho) faz esta troca não acontecer —
    // senão "Liberar" liberaria um texto que não passou pela observação.
    const { data: gravado, error } = await admin
      .from(TABELA_DE_PADROES)
      .update({ estado: para })
      .eq("id", id)
      .eq("organization_id", org.orgId)
      .eq("versao", atual.versao)
      .eq("estado", atual.estado)
      .select(COLUNAS_DO_PADRAO)
      .maybeSingle();
    if (error) return fail("internal_error", error.message, 500, { requestId });
    if (!gravado) return fail("conflict", t("O padrão mudou enquanto você mexia nele. Recarregue a página."), 409, { requestId });
    void audit({
      action: "ai.padrao_de_resposta_estado_alterado",
      actorUserId: user.id,
      organizationId: org.orgId,
      resourceType: RECURSO,
      resourceId: id,
      requestId,
      metadata: { codigo: atual.codigo, de: atual.estado, para, versao: atual.versao },
    });
    return ok(gravado as unknown as PadraoDaTela, { requestId });
  }

  const texto = parsed.data.texto;
  const agente = await agenteDaEmpresa(admin, org.orgId, texto.agent_id);
  if (!agente.ok) return fail("internal_error", agente.mensagem, 500, { requestId });
  if (!agente.existe) return fail("not_found", t("Agente não encontrado nesta empresa."), 404, { requestId });

  const { data: gravado, error } = await admin
    .from(TABELA_DE_PADROES)
    .update({
      agent_id: texto.agent_id,
      nome: texto.nome,
      quando_vale: texto.quando_vale,
      quando_nao_vale: texto.quando_nao_vale,
      exemplos: texto.exemplos,
      ferramentas: texto.ferramentas,
      versao: atual.versao + 1,
      estado: "rascunho",
    })
    .eq("id", id)
    .eq("organization_id", org.orgId)
    .eq("versao", atual.versao)
    .select(COLUNAS_DO_PADRAO)
    .maybeSingle();
  if (error) return fail("internal_error", error.message, 500, { requestId });
  if (!gravado) return fail("conflict", t("O padrão mudou enquanto você mexia nele. Recarregue a página."), 409, { requestId });
  void audit({
    action: "ai.padrao_de_resposta_alterado",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: RECURSO,
    resourceId: id,
    requestId,
    metadata: { codigo: atual.codigo, de_estado: atual.estado, versao: atual.versao + 1, agent_id: texto.agent_id },
  });
  return ok(gravado as unknown as PadraoDaTela, { requestId });
}
