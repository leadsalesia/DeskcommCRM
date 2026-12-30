/**
 * CHAMAR QUEM JÁ É CONTATO E ESTÁ PARADO (PC-093).
 *
 * Por padrão, a abordagem de grupo nunca chama quem já é contato da organização
 * (`ja_e_contato`). Com a chave da organização ligada, o contato que já existe
 * PODE receber o 1º toque quando as duas coisas valem:
 *   - nenhuma mensagem com ele, em nenhum sentido (dele, da equipe ou da IA),
 *     nas últimas `HORAS_SEM_CONVERSA` horas;
 *   - ele não é cliente: nenhum card ganho (`status = 'won'`) e nenhum card no
 *     funil de clientes (`crm_pipelines.is_client_pipeline`).
 *
 * Quem chama pode apertar as duas (PC-124): mais horas sem conversa, e nenhum
 * compromisso marcado para a frente (quem já marcou a ligação não recebe "ainda
 * não consegui falar com você").
 *
 * Chave: `organizations.settings.abordagem_chama_contato_parado = { ligado: true }`.
 * Desligada (o padrão), nada muda. Na dúvida (leitura que falhou), conta como
 * "não chamar": mensagem a quem não devia é pior que mensagem nenhuma.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { phoneLookupVariants } from "../phone-variants";

export const HORAS_SEM_CONVERSA = 24;

const chaveSchema = z.object({ ligado: z.boolean().optional() }).passthrough();

/** Pura: lê a chave de `organizations.settings`. Qualquer forma estranha vale desligada. */
export function chamaContatoParado(settings: unknown): boolean {
  const bruto = (settings as { abordagem_chama_contato_parado?: unknown } | null)?.abordagem_chama_contato_parado;
  const r = chaveSchema.safeParse(bruto);
  return r.success && r.data.ligado === true;
}

export async function lerChaveContatoParado(admin: SupabaseClient, org: string): Promise<boolean> {
  try {
    const { data, error } = await admin.from("organizations").select("settings").eq("id", org).maybeSingle();
    if (error || !data) return false;
    return chamaContatoParado((data as { settings?: unknown }).settings);
  } catch {
    return false;
  }
}

/** Pura: o contato que já existe pode ser chamado? */
export function podeChamarContato(p: { conversouNasUltimasHoras: boolean; ehCliente: boolean; temCompromisso?: boolean }): boolean {
  return !p.conversouNasUltimasHoras && !p.ehCliente && p.temCompromisso !== true;
}

/**
 * O contato e os gêmeos (a outra grafia do número), sem engolir erro: leitura
 * que falha lança, e quem chama conta como "não chamar".
 */
async function idsDoContatoEGemeosEstrito(admin: SupabaseClient, org: string, contatoId: string): Promise<string[]> {
  const ids = new Set<string>([contatoId]);
  const { data: me, error } = await admin
    .from("contacts")
    .select("phone_number")
    .eq("organization_id", org)
    .eq("id", contatoId)
    .maybeSingle();
  if (error) throw new Error("contato_leitura");
  const phone = typeof me?.phone_number === "string" ? me.phone_number : null;
  const variantes = phone ? phoneLookupVariants(phone) : [];
  if (variantes.length === 0) return [...ids];
  const { data: gemeos, error: erroGemeos } = await admin
    .from("contacts")
    .select("id")
    .eq("organization_id", org)
    .in("phone_number", variantes)
    .is("is_merged_into", null);
  if (erroGemeos) throw new Error("gemeos_leitura");
  for (const row of (gemeos ?? []) as Array<{ id: unknown }>) {
    if (typeof row.id === "string") ids.add(row.id);
  }
  return [...ids];
}

/** Um compromisso que não foi cancelado, daqui para a frente. Leitura que falha lança. */
async function temCompromissoMarcado(admin: SupabaseClient, org: string, ids: string[], agora: Date): Promise<boolean> {
  const { data, error } = await admin
    .from("calendar_appointments")
    .select("id")
    .eq("organization_id", org)
    .in("contact_id", ids)
    .is("cancelled_at", null)
    .gte("starts_at", agora.toISOString())
    .limit(1);
  if (error) throw new Error("agenda_leitura");
  return (data ?? []).length > 0;
}

/**
 * O contato que já existe pode receber o 1º toque? Considera os gêmeos (nono
 * dígito). Qualquer leitura que falhe devolve `false`.
 */
export async function contatoParadoPodeSerChamado(
  admin: SupabaseClient,
  org: string,
  contatoId: string,
  agora: Date,
  exigir: { horas?: number; semCompromisso?: boolean } = {},
): Promise<boolean> {
  try {
    const ids = await idsDoContatoEGemeosEstrito(admin, org, contatoId);
    const desde = new Date(agora.getTime() - (exigir.horas ?? HORAS_SEM_CONVERSA) * 3_600_000).toISOString();

    const { data: msgs, error: erroMsg } = await admin
      .from("messages")
      .select("id")
      .eq("organization_id", org)
      .in("contact_id", ids)
      .gte("created_at", desde)
      .limit(1);
    if (erroMsg) return false;

    const { data: cards, error: erroCards } = await admin
      .from("crm_leads")
      .select("status, crm_pipelines!crm_leads_pipeline_id_fkey(is_client_pipeline)")
      .eq("organization_id", org)
      .in("contact_id", ids);
    if (erroCards) return false;
    type Funil = { is_client_pipeline: boolean };
    const ehCliente = ((cards ?? []) as unknown as Array<{ status: string; crm_pipelines: Funil | Funil[] | null }>).some((c) => {
      const funis = Array.isArray(c.crm_pipelines) ? c.crm_pipelines : c.crm_pipelines ? [c.crm_pipelines] : [];
      return c.status === "won" || funis.some((f) => f.is_client_pipeline === true);
    });

    const temCompromisso = exigir.semCompromisso === true && (await temCompromissoMarcado(admin, org, ids, agora));

    return podeChamarContato({
      conversouNasUltimasHoras: (msgs ?? []).length > 0,
      ehCliente,
      temCompromisso,
    });
  } catch {
    return false;
  }
}
