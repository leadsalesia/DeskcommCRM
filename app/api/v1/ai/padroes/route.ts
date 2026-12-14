/**
 * PC-073 — padrões de resposta da empresa.
 *
 * GET  /api/v1/ai/padroes — a lista (todos os estados), para a tela.
 * POST /api/v1/ai/padroes — cria um padrão. Nasce SEMPRE em rascunho: liberar
 *      é outro clique (PATCH), depois da observação.
 *
 * Só o administrador da instalação cria e muda: o padrão liberado decide qual
 * modelo fala com o cliente. A tabela é só do servidor; tudo com a organização
 * da sessão, nunca a do corpo.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import {
  COLUNAS_DO_PADRAO,
  TABELA_DE_PADROES,
  agenteDaEmpresa,
  criarPadraoSchema,
  type PadraoDaTela,
} from "@/lib/ai/padroes-de-resposta/servidor";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const RECURSO = "ai_padroes_de_resposta";
const VIOLACAO_DE_UNICO = "23505";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const { data, error } = await createAdminClient()
    .from(TABELA_DE_PADROES)
    .select(COLUNAS_DO_PADRAO)
    .eq("organization_id", authz.org.orgId)
    .order("codigo", { ascending: true });
  if (error) return fail("internal_error", error.message, 500, { requestId });
  return ok((data ?? []) as unknown as PadraoDaTela[], { requestId });
}

export async function POST(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);
  if (!ehAdminDaInstalacao(user)) {
    return fail("forbidden", t("Só o administrador da instalação cria ou muda padrões de resposta."), 403, {
      requestId,
    });
  }

  const parsed = criarPadraoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const p = parsed.data;

  const admin = createAdminClient();
  const agente = await agenteDaEmpresa(admin, org.orgId, p.agent_id);
  if (!agente.ok) return fail("internal_error", agente.mensagem, 500, { requestId });
  if (!agente.existe) return fail("not_found", t("Agente não encontrado nesta empresa."), 404, { requestId });

  const { data: gravado, error } = await admin
    .from(TABELA_DE_PADROES)
    .insert({
      organization_id: org.orgId,
      agent_id: p.agent_id,
      codigo: p.codigo,
      nome: p.nome,
      quando_vale: p.quando_vale,
      quando_nao_vale: p.quando_nao_vale,
      exemplos: p.exemplos,
      ferramentas: p.ferramentas,
      estado: "rascunho",
      created_by: user.id,
    })
    .select(COLUNAS_DO_PADRAO)
    .single();
  if (error?.code === VIOLACAO_DE_UNICO) {
    return fail("conflict", t("Já existe um padrão com este código nesta empresa."), 409, { requestId });
  }
  if (error || !gravado) return fail("internal_error", error?.message ?? t("Não consegui salvar."), 500, { requestId });

  const novo = gravado as unknown as PadraoDaTela;
  void audit({
    action: "ai.padrao_de_resposta_criado",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: RECURSO,
    resourceId: novo.id,
    requestId,
    // Sem o texto do padrão: código, alcance e versão bastam para o rastro.
    metadata: { codigo: novo.codigo, agent_id: novo.agent_id, versao: novo.versao },
  });

  return ok(novo, { requestId, status: 201 });
}
