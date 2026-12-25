/**
 * GET  /api/v1/channel-sessions/[id]/importar-historico — a última importação
 *      do histórico desta conexão (progresso e relatório).
 * POST /api/v1/channel-sessions/[id]/importar-historico — pede a importação das
 *      conversas antigas que o provedor intermediado guardou (coexistência).
 *      Corpo: `{ pipeline_id, stage_id, triagem? }`.
 *
 * Fork, migration 9012. O POST só ENFILEIRA: quem trabalha é o cron
 * `importacao-de-historico`, em rodadas de 40 s, porque seis meses de caixa de
 * entrada não cabem num request. Nada do que a importação grava acorda IA,
 * automação ou follow-up (ver `lib/channels/importacao-de-historico.ts`).
 *
 * Leitura: qualquer papel da organização. Pedido: `admin` (mexe no funil
 * inteiro de uma vez), e o suporte só-leitura não pede.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { podeGastarForaDoAtendimento } from "@/lib/ai/gasto-fora-do-atendimento/permissao";
import { gastoSoDaAgenciaLigado } from "@/lib/ai/gasto-fora-do-atendimento/servidor";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { conexaoParaImportar } from "@/lib/channels/importacao-de-historico";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

const COLUNAS =
  "id, estado, pipeline_id, stage_id, triagem_ligada, contagens, falhas, criada_em, atualizada_em, concluida_em";

const corpo = z.object({
  pipeline_id: z.uuid(),
  stage_id: z.uuid(),
  triagem: z.boolean().optional().default(true),
});

export async function GET(_req: NextRequest, { params }: Context): Promise<Response> {
  const requestId = randomUUID();
  const auth = await requireRole("viewer", { requestId, resource: "importacoes_de_historico" });
  if (!auth.ok) return auth.response;
  const t = (texto: string) => traduzir(texto, auth.user.idioma);
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return fail("not_found", t("Conexão não encontrada."), 404, { requestId });

  const admin = createAdminClient();
  const conexao = await conexaoParaImportar(admin, auth.org.orgId, id);
  if (!conexao.existe) return fail("not_found", t("Conexão não encontrada."), 404, { requestId });

  const { data } = await admin
    .from("importacoes_de_historico")
    .select(COLUNAS)
    .eq("organization_id", auth.org.orgId)
    .eq("channel_session_id", id)
    .order("criada_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  return ok(
    { disponivel: conexao.disponivel, importacao: data ?? null },
    { requestId },
  );
}

export async function POST(req: NextRequest, { params }: Context): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const auth = await requireRole("admin", { requestId, resource: "importacoes_de_historico" });
  if (!auth.ok) return auth.response;
  const t = (texto: string) => traduzir(texto, auth.user.idioma);
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return fail("not_found", t("Conexão não encontrada."), 404, { requestId });

  const parsed = corpo.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Escolha o funil e a etapa onde os contatos antigos vão entrar."), 422, { requestId });
  }

  const admin = createAdminClient();
  const conexao = await conexaoParaImportar(admin, auth.org.orgId, id);
  if (!conexao.existe) return fail("not_found", t("Conexão não encontrada."), 404, { requestId });
  if (!conexao.disponivel) {
    return fail(
      "validation_failed",
      t("Só a conexão de WhatsApp pelo parceiro guarda o histórico antigo para importar."),
      422,
      { requestId },
    );
  }

  const { data: etapa } = await admin
    .from("crm_stages")
    .select("id")
    .eq("organization_id", auth.org.orgId)
    .eq("pipeline_id", parsed.data.pipeline_id)
    .eq("id", parsed.data.stage_id)
    .maybeSingle();
  if (!etapa) return fail("validation_failed", t("Essa etapa não é do funil escolhido."), 422, { requestId });

  // PC-104: a triagem faz uma chamada de IA por conversa importada. Com o gasto
  // reservado ao administrador da instalação, os contatos entram sem ela.
  const triagem =
    parsed.data.triagem &&
    (podeGastarForaDoAtendimento(auth.user) || !(await gastoSoDaAgenciaLigado(auth.org.orgId)));

  const { data: criada, error } = await admin
    .from("importacoes_de_historico")
    .insert({
      organization_id: auth.org.orgId,
      channel_session_id: id,
      pipeline_id: parsed.data.pipeline_id,
      stage_id: parsed.data.stage_id,
      triagem_ligada: triagem,
      iniciada_por: auth.user.id,
    })
    .select(COLUNAS)
    .single();
  if (error?.code === "23505") {
    return fail("importacao_em_andamento", t("Já tem uma importação em andamento nesta conexão."), 409, { requestId });
  }
  if (error || !criada) return fail("internal_error", t("Não foi possível começar a importação."), 500, { requestId });

  void audit({
    action: "channel.history_import_started",
    actorUserId: auth.user.id,
    organizationId: auth.org.orgId,
    resourceType: "importacao_de_historico",
    resourceId: (criada as { id: string }).id,
    requestId,
    metadata: {
      channel_session_id: id,
      pipeline_id: parsed.data.pipeline_id,
      stage_id: parsed.data.stage_id,
      triagem,
    },
  });
  return ok(criada, { requestId, status: 201 });
}
