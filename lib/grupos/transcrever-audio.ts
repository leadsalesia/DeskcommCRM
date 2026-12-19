/**
 * Transcrever o áudio dos grupos — chave por organização, desligada de fábrica.
 *
 * Por padrão o CRM guarda a mídia de grupo mas NÃO a transcreve (a IA não atende
 * grupos e transcrever custa). Quem lê grupo de cliente (suporte nos grupos,
 * resumo diário) precisa do que foi dito por áudio. Com a chave ligada:
 *
 *   organizations.settings.transcrever_audio_dos_grupos = {
 *     "ligado": true,
 *     "ignorar_telefones": ["5531999990000"],  // a equipe: o áudio dela não é transcrito
 *     "ignorar_lids": ["123456789012345"]      // a equipe quando o WhatsApp só manda o LID
 *   }
 *
 * Só ÁUDIO (imagem e documento continuam de fora: visão custa mais), só o que
 * CHEGA (o que sai do nosso número é da equipe) e nunca de um telefone da lista.
 * Regra do dono do produto (19/12/2026): não gastar crédito transcrevendo áudio
 * que a própria equipe mandou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

const schema = z
  .object({
    ligado: z.boolean().optional(),
    ignorar_telefones: z.array(z.string()).optional(),
    ignorar_lids: z.array(z.string()).optional(),
  })
  .passthrough();

export interface ConfigAudioDosGrupos {
  ligado: boolean;
  /** Só dígitos, com DDI. */
  ignorarTelefones: string[];
  /** Só dígitos: o LID do participante, quando o grupo não revela o telefone. */
  ignorarLids: string[];
}

const DESLIGADO: ConfigAudioDosGrupos = { ligado: false, ignorarTelefones: [], ignorarLids: [] };

function soDigitos(s: string): string {
  return s.replace(/\D/g, "");
}

/** Pura. Qualquer forma estranha vale desligada. */
export function configAudioDosGrupos(settings: unknown): ConfigAudioDosGrupos {
  const r = schema.safeParse((settings as { transcrever_audio_dos_grupos?: unknown } | null)?.transcrever_audio_dos_grupos);
  if (!r.success) return DESLIGADO;
  return {
    ligado: r.data.ligado === true,
    ignorarTelefones: (r.data.ignorar_telefones ?? []).map(soDigitos).filter((d) => d.length >= 10),
    ignorarLids: (r.data.ignorar_lids ?? []).map(soDigitos).filter((d) => d.length >= 5),
  };
}

export interface AudioDeGrupo {
  type: string | null;
  direction: string | null;
  metadata: Record<string, unknown> | null;
}

/** Pura: este áudio de grupo deve ser transcrito? */
export function deveTranscreverAudioDeGrupo(config: ConfigAudioDosGrupos, msg: AudioDeGrupo): boolean {
  if (!config.ligado) return false;
  if (msg.type !== "audio" || msg.direction !== "inbound") return false;
  const remetente = (msg.metadata?.group_sender ?? null) as { phone?: string | null; lid?: string | null } | null;
  const lid = remetente?.lid ? soDigitos(remetente.lid) : "";
  if (lid && config.ignorarLids.includes(lid)) return false;
  const tel = remetente?.phone ? soDigitos(remetente.phone) : "";
  if (!tel) return true;
  const fim = tel.slice(-10);
  return !config.ignorarTelefones.some((d) => d.slice(-10) === fim);
}

/** Lê a chave da organização. Erro de leitura vale desligada (não gasta por engano). */
export async function lerConfigAudioDosGrupos(db: SupabaseClient, org: string): Promise<ConfigAudioDosGrupos> {
  try {
    const { data, error } = await db.from("organizations").select("settings").eq("id", org).maybeSingle();
    if (error || !data) return DESLIGADO;
    return configAudioDosGrupos((data as { settings?: unknown }).settings);
  } catch {
    return DESLIGADO;
  }
}
