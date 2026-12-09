/**
 * PC-069 — ajustar a IA pela conversa.
 *
 * GET  /api/v1/ai/ajustes[?conversation_id=…] — quem lê pode ajustar? Se pode,
 *      os agentes da empresa, o agente que atende a conversa e os ajustes (os da
 *      conversa, ou todos os da empresa sem o filtro). Quem NÃO pode recebe
 *      `pode: false` e listas vazias com 200 — a tela usa isto para decidir se
 *      mostra a ação, e um 403 ali viraria erro em toda conversa aberta.
 * POST /api/v1/ai/ajustes — grava um ajuste a partir de uma mensagem da IA.
 *
 * Salvar NÃO chama IA: o texto do administrador é limpo (uma linha, sem o nome
 * do contato, sem número longo) e gravado. O ajuste ativo vale na resposta
 * seguinte do agente — quem o lê é o turno
 * (`lib/agent-engine/agent/ajustes-pela-conversa.ts`).
 *
 * Tabela só do servidor (migration 9048): cliente admin, sempre com a
 * organização da sessão no filtro.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { z } from "zod";

import { cabeMaisUmAjuste } from "@/lib/ai/ajustes-pela-conversa/teto";
import { limparTextoDoAjuste } from "@/lib/ai/ajustes-pela-conversa/texto";
import { podeAjustarAIA } from "@/lib/ai/ajustes-pela-conversa/permissao";
import {
  COLUNAS_DO_AJUSTE,
  TABELA_DE_AJUSTES,
  ajustesAtivosDaOrg,
  lerConfigDaOrg,
  type AjusteDaTela,
} from "@/lib/ai/ajustes-pela-conversa/servidor";
import {
  MAX_FACA,
  MAX_NAO_FACA,
  TETO_DE_AJUSTES_ATIVOS_POR_AGENTE,
} from "@/lib/ai/ajustes-pela-conversa/vocabulario";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { nomesDosAtendentes } from "@/lib/users/nome-do-atendente";

export const dynamic = "force-dynamic";

const RECURSO = "ai_ajustes_pela_conversa";
/** Teto da lista da tela. Ajuste não se apaga; a lista cresce devagar. */
const MAX_NA_LISTA = 200;

const querySchema = z.object({ conversation_id: z.uuid().optional() });

const postSchema = z.strictObject({
  message_id: z.uuid(),
  /** Nulo = vale para todos os agentes da empresa. */
  agent_id: z.uuid().nullable(),
  nao_faca: z.string().max(MAX_NAO_FACA).nullish(),
  faca: z.string().min(1).max(MAX_FACA),
});

export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);

  const parsed = querySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams.entries()));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, { requestId });
  }
  const conversaId = parsed.data.conversation_id ?? null;

  const admin = createAdminClient();
  const lido = await lerConfigDaOrg(admin, org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });

  if (!podeAjustarAIA(user, org.role, lido.config)) {
    return ok({ pode: false, agentes: [], agente_da_conversa: null, itens: [] }, { requestId });
  }

  const { data: agentesData, error: agentesErr } = await admin
    .from("ai_agents")
    .select("id, name")
    .eq("organization_id", org.orgId)
    .is("archived_at", null)
    .order("name", { ascending: true });
  if (agentesErr) return fail("internal_error", agentesErr.message, 500, { requestId });
  const agentes = (agentesData ?? []) as Array<{ id: string; name: string }>;

  let agenteDaConversa: string | null = null;
  if (conversaId) {
    const { data: conversa } = await admin
      .from("conversations")
      .select("active_ai_agent_id")
      .eq("id", conversaId)
      .eq("organization_id", org.orgId)
      .maybeSingle();
    const ativo = (conversa as { active_ai_agent_id?: string | null } | null)?.active_ai_agent_id ?? null;
    agenteDaConversa = ativo && agentes.some((a) => a.id === ativo) ? ativo : null;
  }

  let consulta = admin
    .from(TABELA_DE_AJUSTES)
    .select(COLUNAS_DO_AJUSTE)
    .eq("organization_id", org.orgId)
    .order("created_at", { ascending: false })
    .limit(MAX_NA_LISTA);
  if (conversaId) consulta = consulta.eq("conversation_id", conversaId);
  const { data: itensData, error: itensErr } = await consulta;
  if (itensErr) return fail("internal_error", itensErr.message, 500, { requestId });
  const itens = (itensData ?? []) as unknown as AjusteDaTela[];

  // O nome de quem ajustou só interessa na lista da empresa; no Inbox a tela
  // só precisa saber QUAIS mensagens já têm ajuste.
  const nomes = conversaId ? new Map<string, string | null>() : await nomesDosAtendentes(itens.map((i) => i.created_by));

  return ok(
    {
      pode: true,
      agentes,
      agente_da_conversa: agenteDaConversa,
      itens: itens.map((i) => ({ ...i, autor_nome: (i.created_by && nomes.get(i.created_by)) || null })),
    },
    { requestId },
  );
}

export async function POST(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);

  const admin = createAdminClient();
  const lido = await lerConfigDaOrg(admin, org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });
  if (!podeAjustarAIA(user, org.role, lido.config)) {
    return fail("forbidden", t("Você não pode ajustar a IA nesta empresa."), 403, { requestId });
  }

  const parsed = postSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const { message_id: messageId, agent_id: agentId } = parsed.data;

  // A mensagem tem de ser desta empresa E ter sido escrita pela IA.
  const { data: msgData, error: msgErr } = await admin
    .from("messages")
    .select("id, conversation_id, contact_id, sent_via, direction, type")
    .eq("id", messageId)
    .eq("organization_id", org.orgId)
    .maybeSingle();
  if (msgErr) return fail("internal_error", msgErr.message, 500, { requestId });
  const msg = msgData as {
    id: string;
    conversation_id: string;
    contact_id: string | null;
    sent_via: string;
    direction: string;
    type: string;
  } | null;
  if (!msg) return fail("not_found", t("Mensagem não encontrada nesta empresa."), 404, { requestId });
  if (msg.sent_via !== "ai" || msg.direction !== "outbound" || msg.type !== "text") {
    return fail("validation_failed", t("Só dá para ajustar a IA a partir de uma mensagem de texto escrita por ela."), 422, {
      requestId,
    });
  }

  if (agentId !== null) {
    const { data: agente, error: agenteErr } = await admin
      .from("ai_agents")
      .select("id")
      .eq("id", agentId)
      .eq("organization_id", org.orgId)
      .is("archived_at", null)
      .maybeSingle();
    if (agenteErr) return fail("internal_error", agenteErr.message, 500, { requestId });
    if (!agente) return fail("validation_failed", t("Agente não encontrado nesta organização."), 422, { requestId });
  }

  // O nome do contato sai do texto antes de gravar: o ajuste entra no prompt de
  // TODA conversa do agente, e ali não é lugar de dado de cliente.
  let nomes: Array<string | null> = [];
  if (msg.contact_id) {
    const { data: contato } = await admin
      .from("contacts")
      .select("name, display_name")
      .eq("id", msg.contact_id)
      .eq("organization_id", org.orgId)
      .maybeSingle();
    // AS DUAS formas do nome, e não "o primeiro que houver": é a lista do que
    // sai do texto, não o rótulo que a tela mostra (esse é `nomeDoContato`). O
    // nome salvo na agenda do celular fica de fora de propósito: só leitores
    // contados o leem (tests/unit/nome-da-agenda-nunca-vai-ao-cliente.test.ts).
    const c = (contato ?? {}) as { name?: string | null; display_name?: string | null };
    nomes = [c.name, c.display_name].map((n) => n ?? null);
  }
  const faca = limparTextoDoAjuste(parsed.data.faca, nomes);
  const naoFaca = limparTextoDoAjuste(parsed.data.nao_faca ?? "", nomes);
  if (faca === "") {
    return fail("validation_failed", t("Escreva como a IA deve fazer."), 422, { requestId });
  }
  if (faca.length > MAX_FACA || naoFaca.length > MAX_NAO_FACA) {
    return fail("validation_failed", t("O texto ficou longo demais. Encurte um pouco."), 422, { requestId });
  }

  const ativos = await ajustesAtivosDaOrg(admin, org.orgId);
  if (!ativos.ok) return fail("internal_error", ativos.mensagem, 500, { requestId });
  if (!cabeMaisUmAjuste(ativos.ativos, agentId)) {
    return fail(
      "ajustes_no_teto",
      t("Esta IA já tem o máximo de ajustes ativos. Desligue um ajuste antes de criar outro."),
      409,
      { requestId, details: { teto: TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } },
    );
  }

  const { data: criado, error: insErr } = await admin
    .from(TABELA_DE_AJUSTES)
    .insert({
      organization_id: org.orgId,
      agent_id: agentId,
      conversation_id: msg.conversation_id,
      message_id: msg.id,
      nao_faca: naoFaca === "" ? null : naoFaca,
      faca,
      estado: "ativo",
      created_by: user.id,
    })
    .select(COLUNAS_DO_AJUSTE)
    .single();
  if (insErr || !criado) {
    return fail("internal_error", insErr?.message ?? t("Não consegui salvar."), 500, { requestId });
  }
  const ajuste = criado as unknown as AjusteDaTela;

  void audit({
    action: "ai.ajuste_pela_conversa_criado",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: RECURSO,
    resourceId: ajuste.id,
    requestId,
    // Sem o texto: a auditoria diz QUE houve ajuste, para quem e de onde; o texto mora na linha.
    metadata: { agent_id: agentId, alcance: agentId === null ? "todos" : "agente", message_id: msg.id },
  });

  return ok(ajuste, { requestId, status: 201 });
}
