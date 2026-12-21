/**
 * QUEM INTERAGE COM A POSTAGEM DA AGENDA (PC-092): quem RESPONDE em cima de
 * uma postagem da agenda dos grupos, ou REAGE a ela, entra na fila da
 * abordagem de grupo — a mesma de quem entra no grupo ou vota "sim" na
 * enquete —, e a IA chama pelo modo que a organização escolheu.
 *
 * Duas chaves, desligadas: `agenda_grupos_config.gatilho_resposta` e
 * `gatilho_reacao`. Além delas, as guardas de sempre: a abordagem ligada e o
 * grupo na lista dela. Conversa de grupo nunca entra em funil nem na IA por
 * aqui: só a FILA é tocada.
 *
 * Só conta interação com POSTAGEM DA AGENDA (pelo id da mensagem guardado no
 * envio): responder a outro participante não põe ninguém na fila. Mensagem do
 * próprio número (`fromMe`) e remoção de reação são ignoradas.
 *
 * LGPD: o telefone só vai para a fila (que já o guarda e o apaga no fim); o
 * log leva a organização e o desfecho, nunca número nem texto. Nunca lança.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { hashDoTelefone, lerConfig as lerConfigDaAbordagem, SO_DIGITOS } from "@/lib/channels/abordagem-de-grupo/regras";
import { enfileirarNaAbordagem } from "@/lib/channels/abordagem-de-grupo/fila";
import { segredoDoServidor } from "@/lib/channels/abordagem-de-grupo/segredo";
import { digitosDoJid } from "@/lib/channels/abordagem-de-grupo/voto";
import { logger } from "@/lib/logger";

import { idCurto } from "./envio";
import { lerConfig } from "./regras";

export type TipoDeInteracao = "resposta" | "reacao";

export interface InteracaoNoGrupo {
  tipo: TipoDeInteracao;
  grupo: string;
  quem: string;
  alvo: string;
}

const GRUPO = /^[0-9-]+@g\.us$/;

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function txt(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** O id citado: `replyTo.id` ou o `contextInfo.stanzaId` cru de qualquer tipo de mensagem. */
function citado(p: Record<string, unknown>): string | null {
  const direto = txt(obj(p.replyTo)?.id);
  if (direto) return direto;
  const mensagem = obj(obj(p._data)?.message);
  for (const v of Object.values(mensagem ?? {})) {
    const id = txt(obj(obj(v)?.contextInfo)?.stanzaId);
    if (id) return id;
  }
  return null;
}

/** Lê a interação num aviso do WhatsApp (puro). `null` quando não é interação de terceiro em grupo. */
export function lerInteracao(evento: string, payload: unknown): InteracaoNoGrupo | null {
  const p = obj(payload);
  if (!p || p.fromMe === true) return null;
  const grupo = txt(p.from);
  const quem = txt(p.participant) ?? txt(p.author);
  if (!grupo || !GRUPO.test(grupo) || !quem || GRUPO.test(quem)) return null;
  if (evento === "message.reaction") {
    const r = obj(p.reaction);
    const alvo = txt(r?.messageId);
    // Texto vazio é a remoção da reação: não chama ninguém.
    if (!alvo || !txt(r?.text)) return null;
    return { tipo: "reacao", grupo, quem, alvo };
  }
  if (evento === "message" || evento === "message.any") {
    const alvo = citado(p);
    return alvo ? { tipo: "resposta", grupo, quem, alvo } : null;
  }
  return null;
}

export type DesfechoDaInteracao =
  | { status: "na_fila"; novas: number }
  | { status: "ignorado"; motivo: "nao_e_postagem" | "sem_telefone" };

export async function registrarInteracaoNaPostagem(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  evento: string,
  payload: unknown,
  opcoes: { agora?: Date; segredo?: string; resolverLid?: (lid: string) => Promise<string | null> } = {},
): Promise<DesfechoDaInteracao | null> {
  const i = lerInteracao(evento, payload);
  if (!i) return null;
  const org = sessao.organization_id;
  try {
    const { data: linhaAgenda } = await admin.from("agenda_grupos_config").select("*").eq("organization_id", org).maybeSingle();
    const agenda = lerConfig(linhaAgenda);
    if (i.tipo === "resposta" ? !agenda.gatilho_resposta : !agenda.gatilho_reacao) return null;

    const { data: linhaAbordagem } = await admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle();
    const abordagem = lerConfigDaAbordagem(linhaAbordagem);
    if (!abordagem.ligada || !abordagem.grupos.includes(i.grupo)) return null;

    const { data: postagem } = await admin
      .from("agenda_grupos_postagens")
      .select("id")
      .eq("organization_id", org)
      .eq("group_chat_id", i.grupo)
      .eq("mensagem_id", idCurto(i.alvo))
      .eq("status", "enviada")
      .limit(1)
      .maybeSingle();
    if (!postagem) return { status: "ignorado", motivo: "nao_e_postagem" };

    let telefone = digitosDoJid(i.quem);
    if (!telefone && i.quem.endsWith("@lid") && opcoes.resolverLid) {
      const traduzido = await opcoes.resolverLid(i.quem.slice(0, -"@lid".length)).catch(() => null);
      const d = traduzido?.replace(/\D/g, "") ?? "";
      telefone = SO_DIGITOS.test(d) ? d : null;
    }
    if (!telefone) return { status: "ignorado", motivo: "sem_telefone" };

    const novas = await enfileirarNaAbordagem(admin, {
      org,
      sessaoId: sessao.id,
      grupo: i.grupo,
      telefone,
      hash: hashDoTelefone(telefone, opcoes.segredo ?? segredoDoServidor()),
      agora: opcoes.agora ?? new Date(),
    });
    if (novas === null) return null;
    logger.info("agenda-dos-grupos: interação com postagem", { organization_id: org, tipo: i.tipo, novas });
    return { status: "na_fila", novas };
  } catch (err) {
    logger.warn("agenda-dos-grupos: falha ao registrar interação", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
