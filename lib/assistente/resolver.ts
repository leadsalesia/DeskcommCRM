/**
 * PC-107 — troca os apelidos que a IA escreveu pelos ids que o servidor leu, e
 * recusa o que não existe ou não cabe. A frase de recusa volta para a IA, que
 * corrige ou pergunta à pessoa. Puro.
 */
import { diaDaSemanaLocal, instanteDe, partesNoFuso } from "@/lib/agenda/fuso";
import { MAX_POSTAGENS_POR_PEDIDO, pedidoSchema, recusaDoHorario } from "@/lib/channels/agenda-dos-grupos/regras";
import { createAutomationRuleSchema } from "@/lib/schemas/webhooks";

import type { AcaoDoModelo, AcaoPronta, CamposDoCard, GatilhoDoAssistente, PassoDescrito } from "./acoes";
import type { ContextoDoEscritorio } from "./contexto";

export type Resolvida = { ok: true; acao: AcaoPronta } | { ok: false; erro: string };
type T = (texto: string) => string;

const nao = (erro: string): Resolvida => ({ ok: false, erro });
const DIAS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
/** "R$", "%"… em nome de etiqueta não vira nada; o código da enquete só aceita a-z, 0-9. */
const codigoDe = (texto: string) =>
  texto.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "enquete";

export function instanteDoTexto(texto: string, fuso: string): Date {
  const [dia, hora] = texto.split(" ") as [string, string];
  const [ano, mes, d] = dia.split("-").map(Number) as [number, number, number];
  const [h, m] = hora.split(":").map(Number) as [number, number];
  return instanteDe({ ano, mes, dia: d, hora: h, minuto: m }, fuso);
}

export function quandoLegivel(i: Date, fuso: string): string {
  const p = partesNoFuso(i, fuso);
  const dois = (n: number) => String(n).padStart(2, "0");
  return `${DIAS[diaDaSemanaLocal(i, fuso)]}, ${dois(p.dia)}/${dois(p.mes)}, às ${dois(p.hora)}h${p.minuto ? dois(p.minuto) : ""}`;
}

function fraseDoGatilho(g: GatilhoDoAssistente, extra: { etapa?: string; etiqueta?: string; dias?: number }, t: T): string {
  const em = (s: string) => s.replace("{etapa}", extra.etapa ?? "").replace("{etiqueta}", extra.etiqueta ?? "").replace("{dias}", String(extra.dias ?? ""));
  switch (g) {
    case "lead.created":
      return t("entrar um contato novo");
    case "lead.stage_changed":
      return extra.etapa ? em(t("um card entrar em {etapa}")) : t("um card mudar de etapa");
    case "lead.won":
      return t("um negócio for ganho");
    case "lead.lost":
      return t("um negócio for perdido");
    case "lead.tag_added":
      return extra.etiqueta ? em(t("um card ganhar a etiqueta {etiqueta}")) : t("um card ganhar uma etiqueta");
    case "appointment.created":
      return t("uma reunião for marcada");
    case "appointment.confirmed":
      return t("uma reunião for confirmada");
    case "appointment.rescheduled":
      return t("uma reunião for remarcada");
    case "appointment.cancelled":
      return t("uma reunião for cancelada");
    case "appointment.completed":
      return t("a pessoa comparecer à reunião");
    case "appointment.no_show":
      return t("a pessoa faltar à reunião");
    case "lead.stage_stale":
      return extra.etapa ? em(t("um card ficar {dias} dias parado em {etapa}")) : em(t("um card ficar {dias} dias parado na mesma etapa"));
    case "lead.silent_for":
      return em(t("o cliente ficar {dias} dias sem mandar mensagem"));
  }
}

export function resolverAcao(a: AcaoDoModelo, c: ContextoDoEscritorio, quem: { id: string; agora: Date; ehAdmin: boolean }, t: T): Resolvida {
  const etapa = (x: string) => c.etapas.get(x);
  const pessoa = (x: string) => c.pessoas.get(x);
  switch (a.tipo) {
    case "criar_automacao": {
      const temTempo = a.quando === "lead.stage_stale" || a.quando === "lead.silent_for";
      if (temTempo && !a.dias) return nao("Falta dizer quantos dias. Pergunte à pessoa.");
      const alvo = a.entrar_na_etapa ? etapa(a.entrar_na_etapa) : undefined;
      if (a.entrar_na_etapa && !alvo) return nao(`Não existe a etapa ${a.entrar_na_etapa}.`);
      if (alvo && a.quando !== "lead.stage_changed" && a.quando !== "lead.stage_stale") {
        return nao("entrar_na_etapa só vale com lead.stage_changed ou lead.stage_stale.");
      }
      const faz: PassoDescrito[] = [];
      const actions: unknown[] = [];
      for (const p of a.faz) {
        switch (p.faz) {
          case "mover_para_etapa": {
            const e = etapa(p.etapa);
            if (!e) return nao(`Não existe a etapa ${p.etapa}.`);
            if (alvo && a.quando === "lead.stage_changed" && alvo.id === e.id) return nao("A automação levaria o card para a etapa em que ele acabou de entrar.");
            actions.push({ type: "create_or_move_lead", config: { pipeline_id: e.pipeline_id, stage_id: e.id } });
            faz.push({ frase: t("levo o card para"), destaque: `${e.nome} (${e.funil})` });
            break;
          }
          case "colocar_etiqueta":
            actions.push({ type: "add_tag", config: { tags: [p.etiqueta], destino: "card" } });
            faz.push({ frase: t("coloco a etiqueta"), destaque: p.etiqueta });
            break;
          case "tirar_etiqueta":
            actions.push({ type: "remove_tag", config: { tags: [p.etiqueta], destino: "card" } });
            faz.push({ frase: t("tiro a etiqueta"), destaque: p.etiqueta });
            break;
          case "criar_tarefa": {
            const para = p.para ? pessoa(p.para) : undefined;
            if (p.para && !para) return nao(`Não existe a pessoa ${p.para}.`);
            actions.push({
              type: "create_task",
              config: { titulo: p.titulo, vence_em_dias: p.prazo_em_dias, atribuir_a: para ? { usuario_id: para.id } : "dono_do_lead", prioridade: "medium" },
            });
            faz.push({
              frase: t("crio a tarefa"),
              destaque: `${p.titulo} · ${para?.nome ?? t("responsável do card")} · ${p.prazo_em_dias === 0 ? t("para o mesmo dia") : t("prazo de {n} dias").replace("{n}", String(p.prazo_em_dias))}`,
            });
            break;
          }
          case "passar_para": {
            const para = pessoa(p.pessoa);
            if (!para) return nao(`Não existe a pessoa ${p.pessoa}.`);
            actions.push({ type: "assign_owner", config: { modo: "fixo", user_id: para.id } });
            faz.push({ frase: t("passo o card para"), destaque: para.nome });
            break;
          }
          case "mandar_whatsapp": {
            // Marcação desconhecida sairia em branco para o cliente.
            if (/[{}]/.test(p.texto.replace(/\{\{(primeiro_nome|nome)\}\}/g, ""))) return nao("No texto, só {{primeiro_nome}} e {{nome}} são aceitos.");
            const n = c.numeros.get(p.numero);
            if (!n) return nao(`Não existe o número ${p.numero}.`);
            actions.push({ type: "send_whatsapp_message", config: { channel_session_id: n.id, template: p.texto } });
            faz.push({ frase: t("mando no WhatsApp, pelo número"), destaque: n.nome, mensagem: p.texto });
            break;
          }
        }
      }
      const corpo = createAutomationRuleSchema.safeParse({
        name: a.nome,
        trigger_event: a.quando,
        conditions:
          a.quando === "lead.stage_changed" && alvo
            ? [{ field: "event.to_stage_id", op: "eq", value: alvo.id }]
            : a.quando === "lead.tag_added" && a.com_a_etiqueta
              ? [{ field: "event.added_tags", op: "contains", value: a.com_a_etiqueta }]
              : [],
        actions,
        trigger_config:
          a.quando === "lead.stage_stale"
            ? { dias: a.dias, pipeline_id: alvo?.pipeline_id ?? null, stage_id: alvo?.id ?? null, proteger_pela_agenda: true }
            : a.quando === "lead.silent_for"
              ? { dias: a.dias, direcao: "do_cliente", pipeline_id: null, proteger_pela_agenda: true }
              : {},
      });
      if (!corpo.success) return nao(corpo.error.issues[0]?.message ?? "Automação inválida.");
      return {
        ok: true,
        acao: {
          tipo: "criar_automacao",
          corpo: corpo.data,
          rotulos: { quando: fraseDoGatilho(a.quando, { etapa: alvo?.nome, etiqueta: a.com_a_etiqueta, dias: a.dias }, t), faz },
        },
      };
    }
    case "ligar_automacao": {
      const r = c.automacoes.get(a.automacao);
      if (!r) return nao(`Não existe a automação ${a.automacao}.`);
      if (r.ligada === a.ligar) return nao(`Ela já está ${a.ligar ? "ligada" : "desligada"}. Diga isso à pessoa.`);
      return { ok: true, acao: { tipo: "ligar_automacao", regra_id: r.id, nome: r.nome, ligar: a.ligar } };
    }
    case "mover_card": {
      const card = c.cards.get(a.card);
      if (!card) return nao("Use buscar_card antes e escolha um dos cards achados.");
      const para = etapa(a.etapa);
      if (!para) return nao(`Não existe a etapa ${a.etapa}.`);
      if (para.pipeline_id !== card.pipeline_id) return nao("Este card é de outro funil. Trocar de funil se faz na tela do card.");
      if (para.id === card.stage_id) return nao("O card já está nessa etapa. Diga isso à pessoa.");
      const de = [...c.etapas.values()].find((e) => e.id === card.stage_id);
      return { ok: true, acao: { tipo: "mover_card", lead_id: card.id, card: card.titulo, de: { id: card.stage_id, nome: de?.nome ?? "—" }, para: { id: para.id, nome: para.nome } } };
    }
    case "mudar_card": {
      const card = c.cards.get(a.card);
      if (!card) return nao("Use buscar_card antes e escolha um dos cards achados.");
      const mudar: CamposDoCard = {};
      const antes: CamposDoCard = {};
      const linhas: Array<{ campo: string; de: string; para: string }> = [];
      if (a.colocar_etiquetas?.length || a.tirar_etiquetas?.length) {
        const tirar = new Set(a.tirar_etiquetas ?? []);
        const novas = [...new Set([...card.tags.filter((x) => !tirar.has(x)), ...(a.colocar_etiquetas ?? [])])];
        if (novas.join("|") !== card.tags.join("|")) {
          mudar.tags = novas;
          antes.tags = card.tags;
          linhas.push({ campo: t("Etiquetas"), de: card.tags.join(", "), para: novas.join(", ") });
        }
      }
      if (a.responsavel) {
        const p = pessoa(a.responsavel);
        if (!p) return nao(`Não existe a pessoa ${a.responsavel}.`);
        if (p.id !== card.owner_user_id) {
          mudar.owner_user_id = p.id;
          antes.owner_user_id = card.owner_user_id;
          linhas.push({ campo: t("Responsável"), de: [...c.pessoas.values()].find((x) => x.id === card.owner_user_id)?.nome ?? "", para: p.nome });
        }
      }
      for (const k of a.campos ?? []) {
        const campo = c.campos.get(k.campo);
        if (!campo || campo.pipeline_id !== card.pipeline_id) return nao(`O campo ${k.campo} não é do funil deste card.`);
        const opcao = campo.opcoes.length ? campo.opcoes.find((o) => o.toLowerCase() === k.valor.toLowerCase()) : k.valor;
        if (k.valor && opcao === undefined) return nao(`${campo.nome} aceita só: ${campo.opcoes.join(", ")}.`);
        const valor = !k.valor ? null : campo.tipo === "number" ? Number(k.valor.replace(/\./g, "").replace(",", ".")) : campo.tipo === "boolean" ? /^(sim|true|1)$/i.test(k.valor) : opcao;
        if (typeof valor === "number" && Number.isNaN(valor)) return nao(`${campo.nome} precisa ser um número.`);
        (mudar.custom_fields ??= {})[campo.chave] = valor;
        (antes.custom_fields ??= {})[campo.chave] = card.custom_fields[campo.chave] ?? null;
        linhas.push({ campo: campo.nome, de: card.custom_fields[campo.chave] == null ? "" : String(card.custom_fields[campo.chave]), para: k.valor });
      }
      if (linhas.length === 0) return nao("Nada muda neste card. Diga isso à pessoa.");
      return { ok: true, acao: { tipo: "mudar_card", lead_id: card.id, card: card.titulo, mudar, antes, linhas } };
    }
    case "criar_tarefa": {
      const para = a.para ? pessoa(a.para) : [...c.pessoas.values()].find((p) => p.id === quem.id);
      if (a.para && !para) return nao(`Não existe a pessoa ${a.para}.`);
      const card = a.card ? c.cards.get(a.card) : undefined;
      if (a.card && !card) return nao("Use buscar_card antes e escolha um dos cards achados.");
      const prazo = a.prazo ? instanteDoTexto(a.prazo, c.fuso) : undefined;
      if (prazo && prazo.getTime() < quem.agora.getTime()) return nao("O prazo já passou.");
      return {
        ok: true,
        acao: {
          tipo: "criar_tarefa",
          corpo: {
            title: a.titulo,
            ...(a.detalhes ? { description: a.detalhes } : {}),
            ...(prazo ? { due_date: prazo.toISOString() } : {}),
            ...(para ? { assigned_to: para.id } : {}),
            ...(card ? { lead_id: card.id } : {}),
          },
          para: para?.nome ?? t("você"),
          ...(card ? { card: card.titulo } : {}),
          ...(prazo ? { prazo: quandoLegivel(prazo, c.fuso) } : {}),
        },
      };
    }
    case "postar_no_grupo": {
      if (!c.agenda_dos_grupos.ligada) return nao("A postagem em grupo está desligada neste escritório. Use chamar_o_time para pedir a ligação.");
      if (/[{}]/.test(`${a.texto ?? ""}${JSON.stringify(a.enquete ?? "").slice(1, -1)}`)) return nao("Mensagem de grupo não troca marcação por nome. Escreva o texto pronto.");
      if (!!a.texto === !!a.enquete) return nao("Mande texto OU enquete, um dos dois.");
      const grupos = a.grupos.map((g) => c.grupos.get(g));
      if (grupos.some((g) => !g)) return nao("Um dos grupos não existe na lista.");
      const numero = new Set(grupos.map((g) => g!.channel_session_id));
      if (numero.size > 1) return nao("Esses grupos são de números diferentes. Programe um número de cada vez.");
      const primeiro = instanteDoTexto(a.enviar_em, c.fuso);
      const recusa = recusaDoHorario(primeiro, quem.agora, c.fuso, c.agenda_dos_grupos);
      if (recusa) return nao(recusa);
      const repetir = a.repetir_nos_dias?.length ? [...new Set(a.repetir_nos_dias)].sort() : null;
      if (repetir && a.marcar_todos) return nao("Marcar todos vale para uma postagem só, sem repetir.");
      const existente = a.enquete
        ? c.enquetes.find((e) => e.ativa && e.pergunta === a.enquete!.pergunta && e.opcoes.map((o) => o.valor).join("|") === a.enquete!.opcoes.join("|"))
        : undefined;
      if (a.enquete && !existente && !quem.ehAdmin) return nao("Só o administrador do escritório cria enquete nova. Diga isso à pessoa.");
      const codigo = existente?.codigo ?? (a.enquete ? `${codigoDe(a.enquete.pergunta)}-${quem.agora.getTime().toString(36).slice(-6)}` : undefined);
      const corpo = pedidoSchema.safeParse({
        channel_session_id: [...numero][0],
        grupos: grupos.map((g) => g!.chat_id),
        tipo: a.enquete ? "enquete" : "texto",
        ...(a.texto ? { texto: a.texto } : { enquete_codigo: codigo }),
        marcar_todos: !a.enquete && a.marcar_todos === true,
        enviar_em: primeiro.toISOString(),
        ...(repetir ? { repetir: { dias: repetir, hora: a.enviar_em.slice(11) } } : {}),
      });
      if (!corpo.success) return nao(corpo.error.issues[0]?.message ?? `Pedido inválido (até ${MAX_POSTAGENS_POR_PEDIDO} postagens).`);
      return {
        ok: true,
        acao: {
          tipo: "postar_no_grupo",
          corpo: corpo.data,
          ...(a.enquete && !existente ? { enquete_nova: { codigo: codigo!, ...a.enquete } } : {}),
          grupos: grupos.map((g) => g!.nome),
          quando: quandoLegivel(primeiro, c.fuso),
          repete: repetir ? repetir.map((d) => DIAS[d]).join(", ") : null,
          ...(a.texto ? { texto: a.texto } : {}),
          ...(a.enquete ? { enquete: a.enquete } : {}),
          marcar_todos: corpo.data.marcar_todos,
        },
      };
    }
    case "fechar_agenda": {
      const dono = a.pessoa ? pessoa(a.pessoa) : [...c.pessoas.values()].find((p) => p.id === quem.id);
      if (!dono) return nao("Diga de quem é a agenda.");
      const minutos = (h: string) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3));
      const inicio = a.das ? minutos(a.das) : 0;
      const fim = a.ate ? minutos(a.ate) : 1440;
      if (fim <= inicio || fim > 1440) return nao("O fim precisa ser depois do começo.");
      const fimDoDia = instanteDoTexto(`${a.dia} 23:59`, c.fuso);
      if (fimDoDia.getTime() < quem.agora.getTime()) return nao("Esse dia já passou.");
      return {
        ok: true,
        acao: {
          tipo: "fechar_agenda",
          corpo: { exception_date: a.dia, user_id: dono.id, start_minute: inicio, end_minute: fim, ...(a.motivo ? { reason: a.motivo } : {}) },
          pessoa: dono.nome,
          dia: quandoLegivel(fimDoDia, c.fuso).split(", às")[0]!,
          horario: a.das || a.ate ? `${a.das ?? "00:00"} – ${a.ate ?? "24:00"}` : t("o dia inteiro"),
          marcados: 0,
        },
      };
    }
  }
}
