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

  const mensagens: string[] = [];
  let fala = false;
  for (const a of r.regra.actions) {
    const x = a.config ?? {};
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
        fala = true;
        detalhe = nomeDe(x.channel_session_id, c, t);
        if (texto(x.template)) mensagens.push(texto(x.template));
        break;
      case "send_email":
        fala ||= x.destinatario === "contato";
        detalhe = texto(x.assunto);
        if (texto(x.corpo)) mensagens.push(texto(x.corpo));
        break;
      case "send_ai_message":
        fala = true;
        detalhe = t("a IA escreve o texto na hora");
        break;
      case "start_message_flow":
        fala = true;
        break;
      case "call_webhook":
        detalhe = (() => {
          try {
            return new URL(texto(x.url)).host;
          } catch {
            return "";
          }
        })();
        break;
    }
    linhas.push({ rotulo: t("Ela faz"), texto: [a.type in ACTION_LABELS ? t(ACTION_LABELS[a.type as ActionType]) : t("uma ação que só a tela da automação mostra"), detalhe].filter(Boolean).join(": ") });
  }
  return { linhas, mensagens, fala_com_cliente: fala };
}
