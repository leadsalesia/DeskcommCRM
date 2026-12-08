/**
 * PC-068 — QUEM VOLTA A ESCREVER JÁ TEM HISTÓRIA: não é captação.
 *
 * ═══ O defeito, medido (Bórbora, 24/11 a 08/12/2026) ═══
 *
 * De 80 cards abertos pela ingestão no funil de entrada, 20 eram de quem já
 * tinha conversa com o escritório: 9 com o card antigo em ganho (a equipe usa a
 * etapa de ganho quando passa o caso adiante), 5 que só falavam com a equipe
 * pelo número interno (que não abre card), 6 perdidos que voltaram. A regra de
 * `garantirLeadDaConversa` — "lead fechado + a pessoa volta = demanda nova" —
 * jogava todos de volta na primeira etapa, e a equipe tirava à mão.
 *
 * ═══ A regra, com a chave ligada ═══
 *
 * O contato sem card ABERTO "já tem história" quando:
 *   1. o card fechado mais recente dele está GANHO; ou
 *   2. está PERDIDO por um motivo que NÃO está na lista
 *      `motivos_que_voltam_a_entrada` (quem só sumiu volta à entrada); ou
 *   3. ele tem conversa num número marcado "não abre card" (Conexões, 9025) em
 *      que a equipe já escreveu — ele é atendido pelo número interno.
 *
 * Quem tem história não ganha card novo e a IA não responde a mensagem: a
 * conversa fica no Inbox, com a equipe. O card antigo fica como está.
 *
 * ═══ Falha cai no comportamento de antes ═══
 *
 * Toda leitura que falhar responde "não tem história", e o card nasce como
 * nascia. Errar para o card é visível e corrigível; errar para o silêncio
 * deixaria a pessoa sem resposta de ninguém — a doença que
 * `nascimento-do-lead.ts` existe para curar.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { configClienteQueVolta, normalizarMotivo, type ConfigClienteQueVolta } from "./cliente-que-volta-config";

/** Por que o contato conta como quem volta. Vai para o log, nunca para o lead. */
export type RazaoDeQuemVolta = "card_ganho" | "card_perdido" | "conversa_no_numero_sem_card";

export type VereditoDeQuemVolta =
  | { volta: false }
  | { volta: true; razao: RazaoDeQuemVolta; leadId: string | null };

const NAO_VOLTA: VereditoDeQuemVolta = { volta: false };

/** A chave da organização. Leitura que falhou = desligada. */
export async function lerConfigClienteQueVolta(
  db: SupabaseClient,
  organizationId: string,
): Promise<ConfigClienteQueVolta> {
  try {
    const { data, error } = await db
      .from("organizations")
      .select("settings")
      .eq("id", organizationId)
      .maybeSingle();
    if (error || !data) {
      if (error) {
        logger.warn("cliente-que-volta: chave não lida (vale desligada)", {
          organization_id: organizationId,
          error: error.message.slice(0, 120),
        });
      }
      return configClienteQueVolta(null);
    }
    return configClienteQueVolta((data as { settings?: unknown }).settings);
  } catch (err) {
    logger.warn("cliente-que-volta: chave não lida (vale desligada)", {
      organization_id: organizationId,
      error: err instanceof Error ? err.message.slice(0, 120) : "desconhecido",
    });
    return configClienteQueVolta(null);
  }
}

/**
 * O contato já tem história com a empresa? Só pergunta quando a chave está
 * ligada; quem chama passa a config já lida. Nunca lança.
 */
export async function avaliarQuemVolta(
  db: SupabaseClient,
  organizationId: string,
  contactId: string,
  config: ConfigClienteQueVolta,
): Promise<VereditoDeQuemVolta> {
  if (!config.ligado) return NAO_VOLTA;
  try {
    // 1 e 2 · o card fechado MAIS RECENTE decide. Um ganho antigo seguido de uma
    // perda "só sumiu" é demanda nova; o contrário é cliente.
    const { data: fechado, error: erroDoFechado } = await db
      .from("crm_leads")
      .select("id, status, lost_reason")
      .eq("organization_id", organizationId)
      .eq("contact_id", contactId)
      .in("status", ["won", "lost"])
      .order("closed_at", { ascending: false, nullsFirst: false })
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (erroDoFechado) throw new Error(erroDoFechado.message);

    if (fechado) {
      const linha = fechado as { id: string; status: string; lost_reason: string | null };
      if (linha.status === "won") return { volta: true, razao: "card_ganho", leadId: linha.id };
      const voltaAEntrada = new Set(config.motivos_que_voltam_a_entrada.map(normalizarMotivo));
      const motivo = linha.lost_reason ? normalizarMotivo(linha.lost_reason) : "";
      if (!voltaAEntrada.has(motivo)) {
        return { volta: true, razao: "card_perdido", leadId: linha.id };
      }
    }

    // 3 · atendido pelo número que não abre card, com a equipe já tendo escrito.
    const { data: numeros, error: erroDosNumeros } = await db
      .from("channel_sessions")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("abre_card", false);
    if (erroDosNumeros) throw new Error(erroDosNumeros.message);
    const idsSemCard = ((numeros ?? []) as Array<{ id: string }>).map((n) => n.id);
    if (idsSemCard.length === 0) return NAO_VOLTA;

    const { data: conversas, error: erroDasConversas } = await db
      .from("conversations")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("contact_id", contactId)
      .in("channel_session_id", idsSemCard);
    if (erroDasConversas) throw new Error(erroDasConversas.message);
    const idsDasConversas = ((conversas ?? []) as Array<{ id: string }>).map((c) => c.id);
    if (idsDasConversas.length === 0) return NAO_VOLTA;

    const { data: escrita, error: erroDaEscrita } = await db
      .from("messages")
      .select("id")
      .eq("organization_id", organizationId)
      .in("conversation_id", idsDasConversas)
      .eq("direction", "outbound")
      .limit(1)
      .maybeSingle();
    if (erroDaEscrita) throw new Error(erroDaEscrita.message);
    return escrita ? { volta: true, razao: "conversa_no_numero_sem_card", leadId: null } : NAO_VOLTA;
  } catch (err) {
    logger.warn("cliente-que-volta: história do contato não lida (o card nasce como antes)", {
      organization_id: organizationId,
      contact_id: contactId,
      error: err instanceof Error ? err.message.slice(0, 120) : "desconhecido",
    });
    return NAO_VOLTA;
  }
}
