/**
 * PC-107 — o que uma automação QUE JÁ EXISTE faz, em frases, para a prévia de ligar
 * ou desligar. Só o nome não basta: "Boas-vindas" não diz que ela manda WhatsApp, nem
 * o texto. O que esta lista não conhece aparece como tal, nunca some. Puro.
 */
import { ACTION_LABELS, TRIGGER_LABELS, type ActionType, type TriggerEvent } from "@/app/app/webhooks/_components/labels";

import type { ContextoDoEscritorio, RegraDoContexto } from "./contexto";

type T = (texto: string) => string;
export interface RegraDescrita {
  linhas: Array<{ rotulo: string; texto: string }>;
  mensagens: string[];
  /** Manda alguma coisa para o cliente, mesmo que o texto não seja fixo. */
  fala_com_cliente: boolean;
  /** Há parte que a prévia não consegue mostrar (o passo a passo de um fluxo, um arquivo). */
  incompleta: boolean;
}

const texto = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Troca o id gravado na regra pelo nome que a pessoa conhece. */
function nomeDe(id: unknown, c: ContextoDoEscritorio, t: T): string {
  const achou =
    [...c.etapas.values()].find((e) => e.id === id) ??
    [...c.funis.values()].find((f) => f.id === id) ??
    [...c.pessoas.values()].find((p) => p.id === id) ??
    [...c.numeros.values()].find((n) => n.id === id);
  if (!achou) return /^[0-9a-f-]{36}$/i.test(texto(id)) ? t("algo que não existe mais") : texto(id);
  return "funil" in achou ? `${achou.nome} (${achou.funil})` : achou.nome;
}

function condicao(k: { field: string; op: string; value: string }, c: ContextoDoEscritorio, t: T): string {
  const campo = k.field.split(".").at(-1) ?? k.field;
  const nomes: Record<string, string> = {
    to_stage_id: t("a etapa nova"),
    from_stage_id: t("a etapa de antes"),
    stage_id: t("a etapa"),
    pipeline_id: t("o funil"),
    added_tags: t("a etiqueta"),
    tags: t("a etiqueta"),
  };
  const op = k.op === "neq" ? t("não é") : k.op === "contains" ? t("tem") : t("é");
  return `${nomes[campo] ?? campo.replaceAll("_", " ")} ${op} ${nomeDe(k.value, c, t)}`;
}

export function descreverRegra(r: RegraDoContexto, c: ContextoDoEscritorio, t: T): RegraDescrita {
  const cfg = (r.regra.trigger_config ?? {}) as { dias?: unknown; pipeline_id?: unknown; stage_id?: unknown };
  const evento = r.regra.trigger_event;
  const linhas = [
    {
      rotulo: t("Quando"),
      // A frase da tela diz "N dias" ("N días" em espanhol): aqui entra o número da regra.
      texto: evento in TRIGGER_LABELS ? t(TRIGGER_LABELS[evento as TriggerEvent]).replace(/\bN (?=d[ií]as)/, `${String(cfg.dias ?? "N")} `) : evento,
    },
  ];
  for (const id of [cfg.pipeline_id, cfg.stage_id]) if (texto(id)) linhas.push({ rotulo: t("Só em"), texto: nomeDe(id, c, t) });
  for (const k of r.regra.conditions) linhas.push({ rotulo: t("Só se"), texto: condicao(k, c, t) });

  const saida: RegraDescrita = { linhas, mensagens: [], fala_com_cliente: false, incompleta: false };
  for (const a of r.regra.actions) descreverAcao(a, c, t, saida);
  return saida;
}

type Acao = { type: string; config?: Record<string, unknown> };

/** Uma ação vira uma linha; o texto que o cliente recebe vai inteiro para `mensagens`. */
function descreverAcao(a: Acao, c: ContextoDoEscritorio, t: T, saida: RegraDescrita, rotulo = t("Ela faz")): void {
  const x = a.config ?? {};
  if (a.type === "ai_decide") {
    // A IA escolhe UMA das opções na hora: todas aparecem, com o texto de cada uma.
    const opcoes = (Array.isArray(x.opcoes) ? x.opcoes : []) as Array<{ rotulo?: unknown; acao?: Acao }>;
    saida.linhas.push({ rotulo: t("Ela faz"), texto: t("a IA escolhe na hora uma das opções abaixo") });
    for (const o of opcoes) if (o.acao) descreverAcao(o.acao, c, t, saida, texto(o.rotulo) || t("Opção"));
    if (opcoes.length === 0) saida.incompleta = true;
    return;
  }
  let detalhe = "";
  switch (a.type) {
    case "create_or_move_lead":
      detalhe = nomeDe(x.stage_id, c, t);
      break;
    case "add_tag":
    case "remove_tag":
      detalhe = Array.isArray(x.tags) ? x.tags.map(String).join(", ") : "";
      break;
    case "assign_owner":
      detalhe = x.modo === "rodizio" ? t("em rodízio") : nomeDe(x.user_id, c, t);
      break;
    case "create_task":
      detalhe = texto(x.titulo);
      break;
    case "send_whatsapp_message":
      saida.fala_com_cliente = true;
      detalhe = [nomeDe(x.channel_session_id, c, t), texto(x.media_url) ? t("com um arquivo junto") : ""].filter(Boolean).join(", ");
      if (texto(x.template)) saida.mensagens.push(texto(x.template));
      if (texto(x.media_url)) saida.incompleta = true;
      break;
    case "send_email":
      saida.fala_com_cliente ||= x.destinatario === "contato";
      // O assunto também é lido pelo cliente: entra no texto e no aviso da OAB.
      saida.mensagens.push([texto(x.assunto), texto(x.corpo)].filter(Boolean).join("\n\n"));
      break;
    case "send_ai_message":
      saida.fala_com_cliente = true;
      detalhe = t("a IA escreve o texto na hora");
      break;
    case "start_message_flow":
      saida.fala_com_cliente = true;
      saida.incompleta = true;
      break;
    case "call_webhook":
      try {
        detalhe = new URL(texto(x.url)).host;
      } catch {
        saida.incompleta = true;
      }
      break;
    default:
      saida.incompleta = true;
  }
  if (!(a.type in ACTION_LABELS)) saida.fala_com_cliente = true; // Ação que não se conhece pode falar com o cliente.
  const nome = a.type in ACTION_LABELS ? t(ACTION_LABELS[a.type as ActionType]) : t("uma ação que só a tela da automação mostra");
  saida.linhas.push({ rotulo, texto: [nome, detalhe].filter(Boolean).join(": ") });
}
