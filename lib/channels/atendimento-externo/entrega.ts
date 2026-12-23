/**
 * Lê a resposta de `message_status` da plataforma de atendimento (PC-101).
 *
 * Puro. A documentação dela (lida em 23/12/2026) mostra a forma da resposta,
 * `{ message_status: "sent", result: "success", code: 200 }`, e NÃO lista os outros
 * estados nem o de falha. Então a régua é assimétrica de propósito: `falhou` exige palavra de falha no ESTADO ou um
 * campo de erro preenchido; o que não se reconhece é `nao_sei` e volta cru para
 * o log. Errar para `nao_sei` deixa a tela como estava; errar para `falhou`
 * faria a equipe repetir uma mensagem que o cliente recebeu.
 */
import type { EntregaConsultada } from "../types";
import { semDigitosLongos } from "./api";

/** Campos que dizem o estado DA MENSAGEM. `result` e `code` são da consulta, não dela. */
const CAMPO_DE_ESTADO = /^(message_?)?(status|state|situacao)$/i;
const CAMPO_DE_ERRO = /^(message_?|status_?)?(error|erro)(_?(message|description|msg|descricao))?$/i;
/** O estado COMEÇA pela falha ("error", "failed: ..."). "Sem erro" não começa. */
const ESTADO_DE_FALHA = /^(error|erro|failed|failure|fail|falha|falhou|undelivered|rejected)\b/i;
/** O estado É a entrega, inteiro: "not delivered" e "não entregue" contêm a palavra e dizem o contrário. */
const ESTADO_DE_ENTREGA = /^(delivered|entregue|read|lida|lido)$/i;
/** Vazio escrito por extenso: um campo de erro com isto não acusa erro nenhum. */
const VAZIO_POR_EXTENSO = /^(none|null|nil|undefined|false|0|n\/?a|-+|ok|success|sucesso|no[ _]errors?|sem[ _]erros?|nenhum(a)?)\.?$/i;

/** Tira endereço (a URL assinada leva token), e-mail e número longo; corta. */
function motivoLimpo(texto: string): string {
  return semDigitosLongos(
    texto
      .replace(/https?:\/\/\S+/gi, "…")
      .replace(/\?token=\S*/gi, "")
      .replace(/[^\s@]+@[^\s@]+/g, "…"),
  )
    .replace(/'?\/tmp\/\S+/g, "")
    .replace(/[\s:'-]+$/, "")
    .slice(0, 200);
}

function textoDe(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

/** Os campos do corpo e de UM nível abaixo (`message: { status }`). */
function campos(corpo: Record<string, unknown>): Array<[string, unknown]> {
  const pares = Object.entries(corpo);
  for (const v of Object.values(corpo)) {
    if (v && typeof v === "object" && !Array.isArray(v)) pares.push(...Object.entries(v as Record<string, unknown>));
  }
  return pares;
}

export function lerEntrega(corpo: Record<string, unknown>): EntregaConsultada {
  const pares = campos(corpo);
  const estado = pares.map(([k, v]) => (CAMPO_DE_ESTADO.test(k) ? textoDe(v) : null)).find((t) => t !== null) ?? null;
  const erro =
    pares
      .map(([k, v]) => (CAMPO_DE_ERRO.test(k) ? textoDe(v) : null))
      .find((t) => t !== null && !VAZIO_POR_EXTENSO.test(t)) ?? null;
  const estadoCru = estado === null ? null : motivoLimpo(estado).slice(0, 60);

  // A entrega dita com todas as letras vence qualquer campo ao lado.
  if (estado !== null && ESTADO_DE_ENTREGA.test(estado)) {
    return { desfecho: "entregue", motivo: null, estado: estadoCru };
  }
  if (erro !== null) return { desfecho: "falhou", motivo: motivoLimpo(erro), estado: estadoCru };
  if (estado !== null && ESTADO_DE_FALHA.test(estado)) {
    const descricao = textoDe(corpo.description) ?? textoDe(corpo.message_status_description) ?? estado;
    return { desfecho: "falhou", motivo: motivoLimpo(descricao), estado: estadoCru };
  }
  return { desfecho: "nao_sei", motivo: null, estado: estadoCru };
}
