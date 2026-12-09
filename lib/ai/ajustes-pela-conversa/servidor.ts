/**
 * PC-069 — o que as rotas do ajuste pela conversa leem do banco.
 *
 * Tudo pelo cliente admin (a tabela é só do servidor) e SEMPRE com a
 * organização da sessão no filtro — nunca a do corpo do pedido.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { configAjustePelaConversa, type ConfigAjustePelaConversa } from "./config";

export const TABELA_DE_AJUSTES = "ai_ajustes_pela_conversa";

/** As colunas que a tela recebe de um ajuste. */
export const COLUNAS_DO_AJUSTE =
  "id, agent_id, conversation_id, message_id, nao_faca, faca, estado, incorporado_na_versao, created_by, created_at, updated_at";

export interface AjusteDaTela {
  id: string;
  agent_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  nao_faca: string | null;
  faca: string;
  estado: string;
  incorporado_na_versao: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type LeituraDaConfig =
  | { ok: true; config: ConfigAjustePelaConversa; settings: Record<string, unknown> }
  | { ok: false; mensagem: string };

/**
 * A chave da empresa. Leitura que falhou é FALHA, não "desligada": tratá-la
 * como `{}` faria a rota de gravação regravar o settings inteiro só com esta
 * chave (mesma guarda de `settings/cliente-que-volta`).
 */
export async function lerConfigDaOrg(admin: SupabaseClient, orgId: string): Promise<LeituraDaConfig> {
  const { data, error } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
  if (error) return { ok: false, mensagem: error.message };
  const settings = ((data as { settings?: Record<string, unknown> | null } | null)?.settings ?? {}) as Record<
    string,
    unknown
  >;
  return { ok: true, config: configAjustePelaConversa(settings), settings };
}

/** Os ajustes ATIVOS da empresa — só o que a conta do teto precisa. */
export async function ajustesAtivosDaOrg(
  admin: SupabaseClient,
  orgId: string,
): Promise<{ ok: true; ativos: Array<{ id: string; agent_id: string | null }> } | { ok: false; mensagem: string }> {
  const { data, error } = await admin
    .from(TABELA_DE_AJUSTES)
    .select("id, agent_id")
    .eq("organization_id", orgId)
    .eq("estado", "ativo");
  if (error) return { ok: false, mensagem: error.message };
  return { ok: true, ativos: (data ?? []) as Array<{ id: string; agent_id: string | null }> };
}
