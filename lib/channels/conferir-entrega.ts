/**
 * A mensagem que o canal aceitou e não entregou deixa de aparecer como enviada
 * (PC-101).
 *
 * Em 22/12 todo áudio da IA que saía por uma plataforma de atendimento falhava
 * lá dentro, depois do "aceitei" da API, e o Inbox mostrava "enviado". Ninguém
 * via: nem a equipe, nem a própria IA, que seguia a conversa como se o cliente
 * tivesse ouvido.
 *
 * Cada mensagem é perguntada nos primeiros minutos de vida, uma vez por rodada,
 * e só nos canais que sabem responder (`consultarEntrega`). Falhou: a linha vira
 * `failed` com o motivo, sai `message.failed` e a Central avisa uma vez por
 * organização por rodada. NÃO reenvia: o mesmo princípio do
 * `recover-stuck-messages`, envio em dobro é pior que não-envio.
 *
 * Não guarda "já perguntei": a janela é curta e limita sozinha (no máximo
 * `JANELA_ATE_MS / 1 min` perguntas por mensagem).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { emitirFalhaDeEntrega, telefoneDoEmbed, type EmbedDoContato } from "@/lib/messaging/falha-de-entrega";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";

import { transportaMensagem } from "./capabilities";
import { getAdapter } from "./index";
import { CHANNEL_SESSION_REF_COLUMNS, resolveSessionRef, type ChannelSessionRef } from "./session-ref";
import type { ChannelAdapter, ChannelProvider } from "./types";

/** Antes disto a plataforma ainda está processando. */
export const JANELA_DE_MS = 45 * 1000;
/** Depois disto a conversa já andou, e a pergunta não vale a chamada. */
export const JANELA_ATE_MS = 6 * 60 * 1000;
/** Teto de perguntas por rodada: cada uma é uma chamada de rede. */
const LIMITE = 40;
/**
 * Passado isto, a rodada para e avisa o que já achou: a plataforma lenta não pode
 * empilhar rodadas (o agendador chama a cada minuto). Quem ficou de fora é
 * perguntado na rodada seguinte, enquanto estiver na janela.
 */
export const PRAZO_DA_RODADA_MS = 40 * 1000;

export const CODIGO_DA_FALHA = "falha_na_plataforma";
/** Estados de quem ainda está a caminho: conhecidos, não precisam de rastro. */
const A_CAMINHO = /^(sent|enviad[ao]|scheduled|agendad[ao]|pending|pendente|queued?|waiting|aguardando|processing|processando)$/i;
const MOTIVO_PADRAO = "A plataforma aceitou a mensagem e não conseguiu entregar.";

interface Linha {
  id: string;
  organization_id: string;
  conversation_id: string;
  contact_id: string | null;
  channel_session_id: string;
  external_id: string;
  sent_via: string;
  contacts: EmbedDoContato;
}

export interface ResultadoDaConferencia {
  perguntadas: number;
  falhas: number;
  organizacoes: number;
}

type SessaoQueResponde = { sessionRef: string; adapter: ChannelAdapter };

/** As conexões vivas cujo canal sabe dizer se a mensagem saiu. */
async function sessoesQueRespondem(admin: SupabaseClient): Promise<Map<string, SessaoQueResponde>> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select(`id, organization_id, ${CHANNEL_SESSION_REF_COLUMNS}`)
    .is("archived_at", null);
  if (error) throw new Error(`sessoes: ${error.message}`);
  const paradas = new Set(await idsDeOrgsParadas(admin));
  const mapa = new Map<string, SessaoQueResponde>();
  for (const s of (data ?? []) as unknown as Array<ChannelSessionRef & { id: string; organization_id: string }>) {
    if (paradas.has(s.organization_id) || !transportaMensagem(s.provider)) continue;
    const adapter = getAdapter(s.provider as ChannelProvider);
    if (adapter.consultarEntrega) mapa.set(s.id, { sessionRef: resolveSessionRef(s), adapter });
  }
  return mapa;
}

export async function conferirEntregas(
  admin: SupabaseClient,
  agora: Date,
  requestId: string,
): Promise<ResultadoDaConferencia> {
  const sessoes = await sessoesQueRespondem(admin);
  if (sessoes.size === 0) return { perguntadas: 0, falhas: 0, organizacoes: 0 };

  const { data, error } = await admin
    .from("messages")
    .select(
      "id, organization_id, conversation_id, contact_id, channel_session_id, external_id, sent_via, contacts:contact_id(phone_number)",
    )
    .eq("direction", "outbound")
    .eq("status", "sent")
    .is("delivered_at", null)
    .not("external_id", "is", null)
    .in("channel_session_id", [...sessoes.keys()])
    .gt("created_at", new Date(agora.getTime() - JANELA_ATE_MS).toISOString())
    .lt("created_at", new Date(agora.getTime() - JANELA_DE_MS).toISOString())
    .order("created_at", { ascending: true })
    .limit(LIMITE);
  if (error) throw new Error(`mensagens: ${error.message}`);

  const linhas = (data ?? []) as unknown as Linha[];
  const falhasPorOrg = new Map<string, string[]>();
  const estadosNovos: Record<string, number> = {};
  const fim = Date.now() + PRAZO_DA_RODADA_MS;
  let perguntadas = 0;

  for (const m of linhas) {
    const sessao = sessoes.get(m.channel_session_id);
    if (!sessao?.adapter.consultarEntrega) continue;
    if (Date.now() > fim) break;
    perguntadas += 1;
    const r = await sessao.adapter.consultarEntrega({
      organizationId: m.organization_id,
      sessionRef: sessao.sessionRef,
      externalId: m.external_id,
    });
    const agoraIso = agora.toISOString();

    if (r.desfecho === "nao_sei") {
      const estado = r.estado ?? "sem_estado";
      if (!A_CAMINHO.test(estado)) estadosNovos[estado] = (estadosNovos[estado] ?? 0) + 1;
      continue;
    }
    if (r.desfecho === "entregue") {
      // Carimba para não perguntar de novo; o `status` segue `sent`, que é o
      // domínio que o resto do produto lê (ver `meta/status-update.ts`).
      await admin
        .from("messages")
        .update({ delivered_at: agoraIso })
        .eq("id", m.id)
        .eq("organization_id", m.organization_id)
        .is("delivered_at", null);
      continue;
    }

    // O `.eq("status", "sent")` é o claim: só quem MUDOU a linha emite e avisa.
    const motivo = r.motivo ?? MOTIVO_PADRAO;
    const { data: marcada, error: erroAoMarcar } = await admin
      .from("messages")
      .update({ status: "failed", error_code: CODIGO_DA_FALHA, error_message: motivo, updated_at: agoraIso })
      .eq("id", m.id)
      .eq("organization_id", m.organization_id)
      .eq("status", "sent")
      .select("id");
    if (erroAoMarcar) {
      logger.error("[conferir-entrega] update falhou", { error: erroAoMarcar.message, message_id: m.id, requestId });
      continue;
    }
    if (((marcada ?? []) as unknown[]).length === 0) continue;

    falhasPorOrg.set(m.organization_id, [...(falhasPorOrg.get(m.organization_id) ?? []), m.conversation_id]);
    await emitirFalhaDeEntrega(admin, {
      organizationId: m.organization_id,
      source: "conferir-entrega",
      requestId,
      falha: {
        message_id: m.id,
        conversation_id: m.conversation_id,
        contact_id: m.contact_id,
        contact: telefoneDoEmbed(m.contacts),
        sent_via: m.sent_via,
        erro: { codigo: CODIGO_DA_FALHA, titulo: motivo },
      },
    });
  }

  let falhas = 0;
  for (const [orgId, conversas] of falhasPorOrg) {
    falhas += conversas.length;
    const { error: erroDoAviso } = await admin.from("agent_inbox_items").insert({
      organization_id: orgId,
      kind: "message_send_stuck",
      severity: "critical",
      title:
        conversas.length === 1
          ? "Uma resposta não chegou ao cliente"
          : `${conversas.length} respostas não chegaram ao cliente`,
      body:
        "A plataforma de atendimento aceitou a mensagem e depois não conseguiu entregar. " +
        "Na conversa, a mensagem aparece como falha, com o motivo. " +
        "Nada foi reenviado automaticamente: confira e responda ao cliente.",
      ref_kind: "conversation",
      ref_id: conversas[0] ?? null,
    });
    if (erroDoAviso) {
      logger.error("[conferir-entrega] aviso na Central falhou", {
        error: erroDoAviso.message,
        organization_id: orgId,
        requestId,
      });
    }
  }

  // O vocabulário da plataforma é aberto: sem este rastro, um estado de falha
  // que ela escreva de outro jeito passaria calado para sempre.
  if (Object.keys(estadosNovos).length > 0) {
    logger.info("[conferir-entrega] estados sem desfecho", { estados: estadosNovos, requestId });
  }
  return { perguntadas, falhas, organizacoes: falhasPorOrg.size };
}
