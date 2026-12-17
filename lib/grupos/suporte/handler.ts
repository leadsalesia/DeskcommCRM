/**
 * Suporte nos grupos dos clientes — consumidor de `message.group_received`.
 *
 * Só roda com `settings.suporte_nos_grupos.ligado` (desligada de fábrica). Para cada
 * mensagem RECEBIDA de um participante que não é do time:
 *  1. acha o card do grupo (`settings.grupos_no_funil`) e a ETAPA dele — é a etapa que diz
 *     de qual cliente é o grupo; a ficha do cliente vem de `fichas[<nome da etapa>]`;
 *  2. sem card ou sem ficha: não fala (registra o motivo);
 *  3. pergunta à IA (ponto `grupo_suporte`) se é dúvida de uso, ajuste ou nada;
 *  4. agenda a resposta em `scheduled_messages` para daqui a 4–7 minutos (o cron de
 *     mensagens agendadas envia, nunca em dobro);
 *  5. ajuste: abre tarefa para o time com a mensagem e a proposta. Não mexe na IA de ninguém.
 *
 * Nunca lança para o dispatcher: toda falha vira `skipped`/`failed` com motivo.
 */
import { generateObject } from "ai";

import { podeGastarComIa } from "@/lib/ai/budget/pode-gastar";
import { computeCost } from "@/lib/ai/cost";
import { DEFAULT_CLASSIFIER_MODEL } from "@/lib/ai/gateway";
import { resolverModeloDoPonto } from "@/lib/ai/gateway-binding";
import { logInvocation } from "@/lib/ai/log-invocation";
import type { EventHandler, EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { criarTarefaInterna } from "@/lib/tarefas/criar-tarefa";

import { fichaDaEtapa, lerConfigSuporteNosGrupos, soDigitos } from "./config";
import { classificacaoSchema, esperaEmMs, promptDoSuporte, textoParaOGrupo } from "./decidir";

export const SUPORTE_NOS_GRUPOS_KEY = "grupo-suporte";
/** O ponto de IA (`lib/ai/pontos/registro.ts`): modelo, teto de gasto e telemetria. */
const TELEMETRIA = { purpose: "grupo_suporte" } as const;
export const PONTO_DO_SUPORTE = TELEMETRIA.purpose;

function pulou(detail: string): HandlerResult {
  return { consumer_key: SUPORTE_NOS_GRUPOS_KEY, status: "skipped", detail };
}

export async function tratarMensagemDeGrupo(row: EventRow, agora = new Date(), sorteio = Math.random()): Promise<HandlerResult> {
  const org = row.organization_id;
  const admin = createAdminClient();
  const config = await lerConfigSuporteNosGrupos(admin, org);
  if (!config.ligado) return pulou("desligado");

  const messageId = typeof row.payload.message_id === "string" ? row.payload.message_id : null;
  const conversationId = typeof row.payload.conversation_id === "string" ? row.payload.conversation_id : null;
  if (!messageId || !conversationId || row.payload.direction !== "inbound") return pulou("nao_e_recebida");

  const { data: msg } = await admin
    .from("messages")
    .select("body, type, metadata, contact_id")
    .eq("organization_id", org)
    .eq("id", messageId)
    .maybeSingle();
  const m = msg as { body: string | null; type: string; metadata: Record<string, unknown> | null; contact_id: string } | null;
  if (!m?.body?.trim() || m.type !== "text") return pulou("sem_texto");

  const remetente = (m.metadata?.group_sender ?? null) as { phone?: string | null } | null;
  const tel = remetente?.phone ? soDigitos(remetente.phone) : "";
  if (tel && config.mencoes.some((d) => d.endsWith(tel.slice(-10)) || tel.endsWith(d.slice(-10)))) {
    return pulou("mensagem_do_time");
  }

  const { data: lead } = await admin
    .from("crm_leads")
    .select("id, crm_stages!crm_leads_stage_id_fkey(name)")
    .eq("organization_id", org)
    .eq("contact_id", m.contact_id)
    .eq("status", "open")
    .limit(1)
    .maybeSingle();
  const l = lead as { id: string; crm_stages: { name: string } | null } | null;
  const ficha = fichaDaEtapa(config.fichas, l?.crm_stages?.name ?? null);
  if (!l || !ficha) return pulou(l ? "etapa_sem_ficha" : "grupo_sem_card");

  const orcamento = await podeGastarComIa(org, PONTO_DO_SUPORTE);
  if (!orcamento.pode) return pulou("teto_de_gasto");
  const resolvido = await resolverModeloDoPonto(PONTO_DO_SUPORTE, org, DEFAULT_CLASSIFIER_MODEL, {
    naFaltaUsarOPadraoDaOrganizacao: true,
  });
  if (!resolvido) return pulou("sem_chave_de_ia");

  const inicio = Date.now();
  let classificacao;
  try {
    const r = await generateObject({
      model: resolvido.model,
      schema: classificacaoSchema,
      system: promptDoSuporte(ficha),
      prompt: m.body.slice(0, 4000),
      temperature: 0,
      maxOutputTokens: 900,
    });
    classificacao = r.object;
    const u = r.usage as { inputTokens?: number; outputTokens?: number };
    logInvocation({
      organization_id: org,
      agent_id: null,
      conversation_id: conversationId,
      message_id: messageId,
      invocation_kind: "triage_classify",
      model: resolvido.modelId,
      prompt_tokens: u.inputTokens ?? 0,
      completion_tokens: u.outputTokens ?? 0,
      latency_ms: Date.now() - inicio,
      cost_cents: await computeCost({
        model: resolvido.modelId,
        promptTokens: u.inputTokens ?? 0,
        completionTokens: u.outputTokens ?? 0,
      }),
      finish_reason: null,
    });
  } catch (err) {
    logger.warn("grupo-suporte: IA não respondeu", { organization_id: org, causa: err instanceof Error ? err.message.slice(0, 120) : "?" });
    return { consumer_key: SUPORTE_NOS_GRUPOS_KEY, status: "error", detail: "ia_falhou" };
  }

  const texto = textoParaOGrupo(classificacao, config.mencoes);
  if (!texto) return pulou("nada_a_responder");

  const sendAt = new Date(agora.getTime() + esperaEmMs(sorteio)).toISOString();
  const { error: erroAgenda } = await admin
    .from("scheduled_messages")
    .insert({ organization_id: org, conversation_id: conversationId, body: texto, send_at: sendAt });
  if (erroAgenda) {
    return { consumer_key: SUPORTE_NOS_GRUPOS_KEY, status: "error", detail: erroAgenda.message.slice(0, 120) };
  }

  if (classificacao.tipo === "ajuste" && config.tarefaParaUsuarioId) {
    await criarTarefaInterna(admin, {
      organizationId: org,
      titulo: `Ajuste pedido no grupo: ${l.crm_stages?.name ?? "cliente"}`,
      venceEmDias: 0,
      atribuirA: { usuario_id: config.tarefaParaUsuarioId },
      prioridade: "high",
      leadId: l.id,
      descricao: [
        `Mensagem do cliente: ${m.body.slice(0, 1500)}`,
        "",
        `Proposta de ajuste (IA do suporte, nada foi alterado): ${classificacao.proposta_de_ajuste || "—"}`,
        "",
        `Conversa: /app/inbox?id=${conversationId}`,
      ].join("\n"),
      origem: "grupo-suporte",
    });
  }

  return { consumer_key: SUPORTE_NOS_GRUPOS_KEY, status: "ok", detail: `${classificacao.tipo}:${sendAt}` };
}

export const suporteNosGruposHandler: EventHandler = {
  key: SUPORTE_NOS_GRUPOS_KEY,
  // Custa IA e fala para fora: org parada não roda.
  naOrgParada: "pula",
  events: ["message.group_received"],
  handle: (row) => tratarMensagemDeGrupo(row),
};
