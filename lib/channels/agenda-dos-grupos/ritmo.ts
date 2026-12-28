import "server-only";

/**
 * O ritmo da agenda dos grupos contra o que já está programado ou saiu: a rota que
 * programa e a prévia do assistente do CRM (PC-107) perguntam aqui, a mesma coisa.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { partesNoFuso } from "@/lib/agenda/fuso";

import { estouroDoRitmo, fraseDoRitmo, mudaQuemEscreve, type ConfigDaAgenda } from "./regras";

/** "05/01 às 10h30", na hora da empresa. */
export function horaDaEmpresa(i: Date, fuso: string): string {
  const p = partesNoFuso(i, fuso);
  const dois = (n: number) => String(n).padStart(2, "0");
  return `${dois(p.dia)}/${dois(p.mes)} às ${dois(p.hora)}h${p.minuto ? dois(p.minuto) : ""}`;
}

/** O primeiro grupo e horário que passam do ritmo, com a frase da recusa; `null` = cabe tudo. */
export async function recusaDoRitmo(
  admin: SupabaseClient,
  org: string,
  grupos: readonly string[],
  horarios: readonly Date[],
  fuso: string,
  config: ConfigDaAgenda,
): Promise<{ grupo: string; frase: string } | null> {
  const folga = 8 * 86_400_000;
  const menor = new Date(Math.min(...horarios.map((h) => h.getTime())) - folga).toISOString();
  const maior = new Date(Math.max(...horarios.map((h) => h.getTime())) + folga).toISOString();
  const { data, error } = await admin
    .from("agenda_grupos_postagens")
    .select("group_chat_id, enviar_em, tipo")
    .eq("organization_id", org)
    .in("group_chat_id", [...grupos])
    .in("status", ["agendada", "enviando", "enviada"])
    .gte("enviar_em", menor)
    .lte("enviar_em", maior);
  if (error) throw new Error(`agenda-dos-grupos: ritmo ilegível (${error.code ?? "sem_codigo"})`);
  const porGrupo = new Map<string, Date[]>();
  for (const e of (data ?? []) as Array<{ group_chat_id: string; enviar_em: string; tipo: string }>) {
    // Abrir e fechar o grupo não são postagem: não gastam a vez de uma mensagem.
    if (mudaQuemEscreve(e.tipo)) continue;
    porGrupo.set(e.group_chat_id, [...(porGrupo.get(e.group_chat_id) ?? []), new Date(e.enviar_em)]);
  }
  for (const grupo of grupos) {
    const estouro = estouroDoRitmo(porGrupo.get(grupo) ?? [], horarios, fuso, config);
    if (estouro) return { grupo, frase: `Passa do ritmo da empresa (${fraseDoRitmo(config)}) em ${horaDaEmpresa(estouro, fuso)}.` };
  }
  return null;
}
