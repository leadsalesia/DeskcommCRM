/**
 * Suporte nos grupos dos clientes — a chave e as fichas, por organização.
 *
 * Chave: `organizations.settings.suporte_nos_grupos`, desligada de fábrica:
 *
 *   {
 *     "ligado": true,
 *     "mencoes": ["5531999990000", "5531988880000"],   // quem é marcado nos ajustes (o time)
 *     "tarefa_para_usuario_id": "<uuid>",               // quem recebe a tarefa do ajuste
 *     "fichas": { "Samantha": "texto da ficha...", "Bórbora": "..." }  // por NOME da etapa
 *   }
 *
 * A ficha de cada cliente mora aqui, editável sem código: cliente novo = etapa nova no
 * funil de grupos + uma ficha com o nome da etapa. Etapa sem ficha = o agente não fala.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

const schema = z
  .object({
    ligado: z.boolean().optional(),
    mencoes: z.array(z.string()).optional(),
    tarefa_para_usuario_id: z.string().uuid().nullable().optional(),
    fichas: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export interface ConfigSuporteNosGrupos {
  ligado: boolean;
  /** Só dígitos, com DDI. */
  mencoes: string[];
  tarefaParaUsuarioId: string | null;
  fichas: Record<string, string>;
}

const DESLIGADO: ConfigSuporteNosGrupos = { ligado: false, mencoes: [], tarefaParaUsuarioId: null, fichas: {} };

export function soDigitos(s: string): string {
  return s.replace(/\D/g, "");
}

/** Pura. Qualquer forma estranha vale desligada. */
export function configSuporteNosGrupos(settings: unknown): ConfigSuporteNosGrupos {
  const r = schema.safeParse((settings as { suporte_nos_grupos?: unknown } | null)?.suporte_nos_grupos);
  if (!r.success) return DESLIGADO;
  return {
    ligado: r.data.ligado === true,
    mencoes: (r.data.mencoes ?? []).map(soDigitos).filter((d) => d.length >= 10),
    tarefaParaUsuarioId: r.data.tarefa_para_usuario_id ?? null,
    fichas: r.data.fichas ?? {},
  };
}

export async function lerConfigSuporteNosGrupos(db: SupabaseClient, org: string): Promise<ConfigSuporteNosGrupos> {
  try {
    const { data, error } = await db.from("organizations").select("settings").eq("id", org).maybeSingle();
    if (error || !data) return DESLIGADO;
    return configSuporteNosGrupos((data as { settings?: unknown }).settings);
  } catch {
    return DESLIGADO;
  }
}

/** Ficha da etapa: casa pelo nome sem acento nem caixa, para "Borbora" achar "Bórbora". */
export function fichaDaEtapa(fichas: Record<string, string>, etapa: string | null): string | null {
  if (!etapa) return null;
  const norma = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
  const alvo = norma(etapa);
  for (const [nome, ficha] of Object.entries(fichas)) {
    if (norma(nome) === alvo && ficha.trim()) return ficha;
  }
  return null;
}
