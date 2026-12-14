/**
 * PC-073 — o que as rotas dos padrões de resposta leem e validam.
 *
 * Tudo pelo cliente admin (a tabela é só do servidor) e SEMPRE com a
 * organização da sessão no filtro — nunca a do corpo do pedido.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { configPadroesNoModeloMenor, type ConfigPadroesNoModeloMenor } from "./config";
import {
  CODIGO_DO_PADRAO_RX,
  ESTADOS_DO_PADRAO,
  FERRAMENTAS_PERMITIDAS_EM_PADRAO,
  MAX_EXEMPLOS,
  MAX_NOME,
  MAX_QUANDO_NAO_VALE,
  MAX_QUANDO_VALE,
  MAX_TEXTO_DO_EXEMPLO,
  MIN_EXEMPLOS,
} from "./vocabulario";

export const TABELA_DE_PADROES = "ai_padroes_de_resposta";

/** As colunas que a tela recebe de um padrão. */
export const COLUNAS_DO_PADRAO =
  "id, agent_id, codigo, nome, quando_vale, quando_nao_vale, exemplos, ferramentas, versao, estado, created_by, created_at, updated_at";

export interface PadraoDaTela {
  id: string;
  agent_id: string | null;
  codigo: string;
  nome: string;
  quando_vale: string;
  quando_nao_vale: string;
  exemplos: Array<{ cliente: string; resposta: string }>;
  ferramentas: string[];
  versao: number;
  estado: (typeof ESTADOS_DO_PADRAO)[number];
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

const textoComTeto = (max: number) =>
  z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1).max(max));

/** O texto de um padrão — o mesmo na criação e na edição. */
export const textoDoPadraoSchema = z.strictObject({
  nome: textoComTeto(MAX_NOME),
  quando_vale: textoComTeto(MAX_QUANDO_VALE),
  quando_nao_vale: textoComTeto(MAX_QUANDO_NAO_VALE),
  exemplos: z
    .array(
      z.strictObject({
        cliente: textoComTeto(MAX_TEXTO_DO_EXEMPLO),
        resposta: textoComTeto(MAX_TEXTO_DO_EXEMPLO),
      }),
    )
    .min(MIN_EXEMPLOS)
    .max(MAX_EXEMPLOS),
  ferramentas: z.array(z.enum(FERRAMENTAS_PERMITIDAS_EM_PADRAO)).max(FERRAMENTAS_PERMITIDAS_EM_PADRAO.length).default([]),
  agent_id: z.uuid().nullable().default(null),
});

/** Criação: o texto mais o código, que não muda depois. Nasce em rascunho. */
export const criarPadraoSchema = textoDoPadraoSchema.extend({
  codigo: z
    .string()
    .transform((s) => s.trim().toUpperCase())
    .pipe(z.string().regex(CODIGO_DO_PADRAO_RX)),
});

/**
 * Edição: OU o texto (que sobe a versão e devolve o padrão a rascunho), OU a
 * troca de estado. Nunca os dois juntos — mudar o texto e liberar no mesmo
 * clique liberaria um texto que ninguém leu.
 */
export const editarPadraoSchema = z.union([
  z.strictObject({ estado: z.enum(ESTADOS_DO_PADRAO) }),
  z.strictObject({ texto: textoDoPadraoSchema }),
]);

export type LeituraDaConfig =
  | { ok: true; config: ConfigPadroesNoModeloMenor; settings: Record<string, unknown> }
  | { ok: false; mensagem: string };

/**
 * A chave da empresa. Leitura que falhou é FALHA, não "desligada": tratá-la
 * como `{}` faria a rota de gravação regravar o settings inteiro só com esta
 * chave (mesma guarda de `settings/ajuste-pela-conversa`).
 */
export async function lerConfigDosPadroes(admin: SupabaseClient, orgId: string): Promise<LeituraDaConfig> {
  const { data, error } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
  if (error) return { ok: false, mensagem: error.message };
  const settings = ((data as { settings?: Record<string, unknown> | null } | null)?.settings ?? {}) as Record<
    string,
    unknown
  >;
  return { ok: true, config: configPadroesNoModeloMenor(settings), settings };
}

/** Quantos padrões estão liberados na empresa (para o teto). */
export async function contarLiberados(
  admin: SupabaseClient,
  orgId: string,
): Promise<{ ok: true; n: number } | { ok: false; mensagem: string }> {
  const { count, error } = await admin
    .from(TABELA_DE_PADROES)
    .select("id", { count: "exact", head: true })
    .eq("organization_id", orgId)
    .eq("estado", "liberado");
  if (error) return { ok: false, mensagem: error.message };
  return { ok: true, n: count ?? 0 };
}

/** O agente informado é desta empresa? (`null` = todos os agentes, sempre vale.) */
export async function agenteDaEmpresa(
  admin: SupabaseClient,
  orgId: string,
  agentId: string | null,
): Promise<{ ok: true; existe: boolean } | { ok: false; mensagem: string }> {
  if (agentId === null) return { ok: true, existe: true };
  const { data, error } = await admin
    .from("ai_agents")
    .select("id")
    .eq("id", agentId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (error) return { ok: false, mensagem: error.message };
  return { ok: true, existe: data !== null };
}

/**
 * Transições permitidas. Qualquer estado pode ir a `suspenso` (é o botão de
 * emergência); `liberado` só a partir de `observacao` ou `suspenso` — nunca
 * direto do rascunho, para o texto passar pela observação antes de responder.
 */
export function transicaoPermitida(de: string, para: string): boolean {
  if (de === para) return false;
  if (para === "suspenso") return true;
  if (para === "rascunho") return true;
  if (para === "observacao") return de === "rascunho" || de === "suspenso";
  if (para === "liberado") return de === "observacao" || de === "suspenso";
  return false;
}
