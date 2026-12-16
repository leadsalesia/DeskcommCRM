/**
 * Grupo ligado vira UM card no funil — só com a chave da organização ligada.
 *
 * Chave: `organizations.settings.grupos_no_funil = { ligado: true, pipeline_id?: uuid }`.
 * Desligada (o padrão de toda organização), nada muda: o grupo fica só no chat, como
 * sempre foi. Ligada, o contato do grupo (`kind = 'whatsapp_group'`) ganha um card no
 * funil escolhido (primeira etapa aberta) ou, sem funil escolhido, no funil de entrada.
 * O card se move entre etapas como qualquer outro, pela mão de quem opera.
 *
 * O que o card de grupo NUNCA faz, ligado ou não:
 *  - acordar a IA: a mensagem de grupo emite `message.group_received`, nunca `message.received`;
 *  - entrar em follow-up: o banco recusa inscrever contato de grupo (migration 9056);
 *  - subir sozinho no funil pela resposta: `fn_conversa_respondeu_sobe_no_funil` pula `is_group`;
 *  - entrar em lista ou campanha: elas leem contatos `person`.
 *
 * Best-effort: a mensagem do grupo já está gravada quando isto roda. Falha aqui vira log,
 * nunca derruba a entrada.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { funilDeEntrada } from "@/lib/leads/nascimento-do-lead";
import { logger } from "@/lib/logger";

export const TAG_DO_CARD_DE_GRUPO = "grupo-whatsapp";

const configSchema = z
  .object({
    ligado: z.boolean().optional(),
    pipeline_id: z.string().uuid().nullable().optional(),
  })
  .passthrough();

export interface ConfigGruposNoFunil {
  ligado: boolean;
  pipelineId: string | null;
}

/** Pura: lê a chave de `organizations.settings`. Qualquer forma estranha vale desligada. */
export function configGruposNoFunil(settings: unknown): ConfigGruposNoFunil {
  const bruto = (settings as { grupos_no_funil?: unknown } | null)?.grupos_no_funil;
  const r = configSchema.safeParse(bruto);
  if (!r.success) return { ligado: false, pipelineId: null };
  return { ligado: r.data.ligado === true, pipelineId: r.data.pipeline_id ?? null };
}

export async function lerConfigGruposNoFunil(db: SupabaseClient, org: string): Promise<ConfigGruposNoFunil> {
  try {
    const { data, error } = await db.from("organizations").select("settings").eq("id", org).maybeSingle();
    if (error || !data) return { ligado: false, pipelineId: null };
    return configGruposNoFunil((data as { settings?: unknown }).settings);
  } catch {
    return { ligado: false, pipelineId: null };
  }
}

async function primeiraEtapaAberta(
  db: SupabaseClient,
  org: string,
  pipelineId: string,
): Promise<{ pipelineId: string; stageId: string } | null> {
  const { data, error } = await db
    .from("crm_stages")
    .select("id")
    .eq("organization_id", org)
    .eq("pipeline_id", pipelineId)
    .eq("is_archived", false)
    .eq("is_won", false)
    .eq("is_lost", false)
    .order("position", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return { pipelineId, stageId: (data as { id: string }).id };
}

export type DesfechoDoCardDeGrupo = "desligado" | "criado" | "ja_existe" | "sem_funil" | "erro";

/**
 * Garante o card do grupo. Idempotente: `fn_nascer_lead_da_conversa` serializa por
 * (organização, contato) e devolve NULL quando já há card aberto.
 */
export async function garantirCardDoGrupo(
  db: SupabaseClient,
  e: { organizationId: string; contactId: string; conversationId: string; subject: string | null },
): Promise<DesfechoDoCardDeGrupo> {
  try {
    const config = await lerConfigGruposNoFunil(db, e.organizationId);
    if (!config.ligado) return "desligado";

    const escolhido = config.pipelineId ? await primeiraEtapaAberta(db, e.organizationId, config.pipelineId) : null;
    const destino = escolhido ?? (await funilDeEntrada(db, e.organizationId));
    if ("erro" in destino) return "sem_funil";

    const titulo = e.subject?.trim() || "Grupo de WhatsApp";
    const { data: novoId, error } = await db.rpc("fn_nascer_lead_da_conversa", {
      p_org: e.organizationId,
      p_contact: e.contactId,
      p_pipeline: destino.pipelineId,
      p_stage: destino.stageId,
      p_title: titulo,
      p_source: "whatsapp_group",
      p_source_metadata: {},
      p_tags: [TAG_DO_CARD_DE_GRUPO],
    });
    if (error) {
      logger.warn("grupos.card: card do grupo não nasceu", {
        organization_id: e.organizationId,
        causa: error.message.slice(0, 120),
      });
      return "erro";
    }
    if (!novoId) return "ja_existe";

    await emitLeadActivity(db, {
      organizationId: e.organizationId,
      leadId: novoId as string,
      contactId: e.contactId,
      type: "lead_created",
      sourceModule: "grupos.card",
      sourceId: e.conversationId,
      actor: { type: "webhook_source", id: "grupo-ligado" },
      reason: "grupo de WhatsApp ligado (chave grupos no funil)",
    });
    logger.info("grupos.card: card do grupo criado", {
      organization_id: e.organizationId,
      lead_id: novoId,
      pipeline_id: destino.pipelineId,
    });
    return "criado";
  } catch (err) {
    logger.warn("grupos.card: falha ao garantir o card (a mensagem entrou assim mesmo)", {
      organization_id: e.organizationId,
      causa: err instanceof Error ? err.message.slice(0, 120) : "desconhecido",
    });
    return "erro";
  }
}
