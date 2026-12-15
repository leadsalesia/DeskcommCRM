/**
 * O GRUPO DE ORIGEM DO CONTATO, para o campo `{grupo}` do título da agenda.
 *
 * Quem entra num grupo observado pela abordagem (PC-076) ganha uma linha em
 * `abordagens_de_grupo`, com o grupo de onde veio. O telefone dessa linha é
 * apagado quando a sequência termina; o que fica é o HMAC dele — e é por ele
 * que o contato é achado aqui, sem guardar nem logar telefone nenhum.
 *
 * O rótulo ("Grupo 5") vem de `abordagem_grupo_config.rotulos`, um mapa
 * `{ chat id do grupo: rótulo }` que o escritório preenche. Grupo sem rótulo,
 * contato que não veio de grupo, chave sem segredo ou leitura que falhou:
 * `null`, e o título sai como sempre. Nunca lança — o formato é acabamento,
 * marcar é o que importa.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { hashDoTelefone } from "@/lib/channels/abordagem-de-grupo/regras";
import { segredoDoServidor } from "@/lib/channels/abordagem-de-grupo/segredo";
import { logger } from "@/lib/logger";

export const TETO_DO_ROTULO = 40;

/** Lê o mapa de rótulos. Torto = vazio; só textos curtos e não vazios contam. */
export function lerRotulos(bruto: unknown): Record<string, string> {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return {};
  const saida: Record<string, string> = {};
  for (const [chat, rotulo] of Object.entries(bruto as Record<string, unknown>)) {
    if (typeof rotulo !== "string") continue;
    const limpo = rotulo.replace(/\s+/g, " ").trim();
    if (limpo && limpo.length <= TETO_DO_ROTULO) saida[chat] = limpo;
  }
  return saida;
}

/**
 * O rótulo do grupo de onde o contato veio, ou `null`.
 *
 * `admin` precisa ser o client de serviço: as duas tabelas da abordagem não
 * têm policy (só o servidor lê). A organização vem do contexto da requisição,
 * nunca do corpo, e filtra as duas leituras.
 */
export async function rotuloDoGrupoDeOrigem(
  admin: SupabaseClient,
  organizationId: string,
  telefone: string | null | undefined,
  segredo?: string,
): Promise<string | null> {
  const digitos = (telefone ?? "").replace(/\D/g, "");
  if (digitos.length < 10) return null;
  try {
    const chave = segredo ?? segredoDoServidor();
    if (!chave) return null;
    const hash = hashDoTelefone(digitos, chave);
    const [{ data: linha }, { data: config }] = await Promise.all([
      admin
        .from("abordagens_de_grupo")
        .select("group_chat_id")
        .eq("organization_id", organizationId)
        .eq("telefone_hash", hash)
        .maybeSingle(),
      admin
        .from("abordagem_grupo_config")
        .select("rotulos")
        .eq("organization_id", organizationId)
        .maybeSingle(),
    ]);
    const grupo = (linha as { group_chat_id?: string } | null)?.group_chat_id;
    if (!grupo) return null;
    return lerRotulos((config as { rotulos?: unknown } | null)?.rotulos)[grupo] ?? null;
  } catch (e) {
    logger.warn("[agenda] grupo de origem: leitura falhou; título sem grupo", {
      organization_id: organizationId,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}
