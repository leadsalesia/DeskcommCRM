/**
 * PC-077 — A ETAPA "SÓ ATENDIMENTO HUMANO" NO ATALHO DO TEXTO FIXO.
 *
 * O texto fixo do fluxo tem dois caminhos de envio que disputam o mesmo job: o
 * agent-worker (`sendFixedOutbound`, em `lib/agent-engine/agent/followup-turn.ts`)
 * e este atalho do cron (`enviarTextoFixoPendente`). O worker sempre conferiu a
 * etapa: com o negócio numa etapa "só atendimento humano", o passo não sai e a
 * conversa passa para uma pessoa. O atalho NÃO conferia, e mandava — então o mesmo
 * passo saía ou não conforme quem pegasse o job primeiro.
 *
 * A regra aqui é a do worker, sem repeti-la: com a etapa marcada e o fluxo SEM a
 * opção `envia_texto_em_etapa_so_humano`, o atalho não toca no job e deixa o
 * worker decidir (ele passa a conversa para uma pessoa, como sempre). Com a opção
 * (fluxo manual marcado), o atalho manda, como o worker também manda.
 *
 * Qualquer falha de leitura responde "deixa para o worker": errar para o lado do
 * humano é o erro barato (regra de `etapa-exige-humano.ts`).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type DecisaoDoAtalho = "segue" | "deixa_para_o_worker";

/** O gatilho do fluxo libera texto fixo e áudio em etapa "só atendimento humano"? */
export function gatilhoLiberaTextoEmEtapaSoHumano(trigger: unknown): boolean {
  if (trigger === null || typeof trigger !== "object") return false;
  const t = trigger as Record<string, unknown>;
  return t.kind === "manual" && t.envia_texto_em_etapa_so_humano === true;
}

export async function decidirEtapaSoHumanoNoAtalho(
  admin: SupabaseClient,
  orgId: string,
  contactId: string,
  enrollmentId: string,
): Promise<DecisaoDoAtalho> {
  try {
    const { data: negocios, error } = await admin
      .from("crm_leads")
      .select("id, crm_stages!crm_leads_stage_id_fkey(requires_human, is_archived)")
      .eq("organization_id", orgId)
      .eq("contact_id", contactId)
      .eq("status", "open");
    if (error) return "deixa_para_o_worker";
    const temEtapaSoHumano = (negocios ?? []).some((n) => {
      const etapa = (n as { crm_stages: unknown }).crm_stages;
      const e = (Array.isArray(etapa) ? etapa[0] : etapa) as
        | { requires_human?: boolean; is_archived?: boolean }
        | null
        | undefined;
      return e?.requires_human === true && e?.is_archived !== true;
    });
    if (!temEtapaSoHumano) return "segue";

    const { data: inscricao, error: erroInscricao } = await admin
      .from("followup_enrollments")
      .select("pointer_id")
      .eq("organization_id", orgId)
      .eq("id", enrollmentId)
      .maybeSingle();
    if (erroInscricao || !inscricao) return "deixa_para_o_worker";
    const { data: fluxo, error: erroFluxo } = await admin
      .from("followup_flow_pointers")
      .select("trigger_config")
      .eq("organization_id", orgId)
      .eq("id", (inscricao as { pointer_id: string }).pointer_id)
      .maybeSingle();
    if (erroFluxo || !fluxo) return "deixa_para_o_worker";
    return gatilhoLiberaTextoEmEtapaSoHumano((fluxo as { trigger_config: unknown }).trigger_config)
      ? "segue"
      : "deixa_para_o_worker";
  } catch {
    return "deixa_para_o_worker";
  }
}
