/**
 * PC-107 — troca os apelidos que a IA escreveu pelos ids que o servidor leu, e
 * recusa o que não existe ou não cabe. A frase de recusa volta para a IA, que
 * corrige ou pergunta à pessoa. Puro.
 */
import { diaDaSemanaLocal, instanteDe, partesNoFuso } from "@/lib/agenda/fuso";
import { comArrobaAll, horariosDoPedido, MAX_POSTAGENS_POR_PEDIDO, opcoesParaOGrupo, pedidoSchema, recusaDoHorario } from "@/lib/channels/agenda-dos-grupos/regras";
import { createAutomationRuleSchema } from "@/lib/schemas/webhooks";

import type { AcaoDoModelo, AcaoPronta, CamposDoCard, GatilhoDoAssistente, PassoDescrito } from "./acoes";
import type { CardDoContexto, ContextoDoEscritorio, EtapaDoContexto } from "./contexto";
import { descreverRegra } from "./descrever-regra";
import { lerValor, mostrarValor } from "./valor-do-campo";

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

const EH_REUNIAO = /^appointment\./;
const EH_TEMPO = (g: string) => g === "lead.stage_stale" || g === "lead.silent_for";

/**
 * Mover por automação só funciona em alguns pares de gatilho e destino, e o motor
 * recusa os outros calado, um card de cada vez. Aqui a regra já nasce certa: o funil
 * vira condição, a frase diz o que acontece de verdade, e o par impossível é recusado.
 */
function moverPorAutomacao(
  quando: GatilhoDoAssistente,
  origem: EtapaDoContexto | undefined,
  funilEscolhido: string | null,
  e: EtapaDoContexto,
  t: T,
): { erro: string } | { frase: string; so_no_funil?: string; fora_do_funil?: string } {
  if (e.fecha) return { erro: "Automação não fecha negócio por aqui: ganho e perda pedem a decisão de uma pessoa. Sugira etiqueta ou tarefa, ou chamar_o_time." };
  if (quando === "lead.won") {
    if (funilEscolhido === e.pipeline_id) return { erro: "O negócio ganho não sai da etapa de ganho no mesmo funil. Só dá para criar o card em OUTRO funil." };
    return { frase: t("crio um card novo em"), fora_do_funil: e.pipeline_id };
  }
  if (quando === "lead.tag_added") return { frase: t("levo o card para") };
  if (EH_REUNIAO.test(quando)) return { frase: t("levo o card da pessoa (ou crio um, se ela não tiver) para") };
  const de = origem?.pipeline_id ?? funilEscolhido;
  if (de && de !== e.pipeline_id) return { erro: `Neste gatilho o card só muda de etapa dentro do mesmo funil. Escolha uma etapa do mesmo funil ou use chamar_o_time.` };
  return { frase: t("levo o card para"), so_no_funil: e.pipeline_id };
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

/** "Maria Silva · Vendas › Novo · final 1234": o título sozinho não distingue duas Marias. */
function nomeDoCard(card: CardDoContexto, c: ContextoDoEscritorio, t: T): string {
  const e = [...c.etapas.values()].find((x) => x.id === card.stage_id);
  return [card.titulo, e ? `${e.funil} › ${e.nome}` : null, card.final_do_telefone ? `${t("telefone final")} ${card.final_do_telefone}` : null].filter(Boolean).join(" · ");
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
      const escolhido = a.no_funil ? c.funis.get(a.no_funil) : undefined;
      if (a.no_funil && !escolhido) return nao(`Não existe o funil ${a.no_funil}.`);
      if (escolhido && EH_REUNIAO.test(a.quando)) return nao("Gatilho de reunião vale para a agenda toda: não use no_funil.");
      if (escolhido && alvo && alvo.pipeline_id !== escolhido.id) return nao("A etapa não é desse funil.");
      const mandaWhats = a.faz.some((p) => p.faz === "mandar_whatsapp");
      if (mandaWhats && EH_TEMPO(a.quando) && !alvo && !escolhido) return nao("Para mandar mensagem a quem ficou parado, falta o funil. Pergunte qual.");
      /** O funil a que a regra se limita, pela escolha ou porque mover assim só funciona nele. */
      let soNoFunil: string | null = escolhido?.id ?? null;
      let foraDoFunil: string | null = null;
      const faz: PassoDescrito[] = [];
      const actions: unknown[] = [];
      for (const p of a.faz) {
        switch (p.faz) {
          case "mover_para_etapa": {
            // O motor faz uma mudança de etapa por acontecimento e recusa a segunda.
            if (actions.some((x) => (x as { type: string }).type === "create_or_move_lead")) return nao("Uma automação leva o card para uma etapa só. Faça uma automação para cada etapa.");
            const e = etapa(p.etapa);
            if (!e) return nao(`Não existe a etapa ${p.etapa}.`);
            if (alvo && alvo.id === e.id) return nao("A automação levaria o card para a etapa em que ele já está.");
            const m = moverPorAutomacao(a.quando, alvo, soNoFunil, e, t);
            if ("erro" in m) return nao(m.erro);
            soNoFunil = m.so_no_funil ?? soNoFunil;
            foraDoFunil = m.fora_do_funil ?? foraDoFunil;
            actions.push({ type: "create_or_move_lead", config: { pipeline_id: e.pipeline_id, stage_id: e.id } });
            faz.push({ frase: m.frase, destaque: `${e.nome} (${e.funil})` });
            break;
          }
          case "colocar_etiqueta":
            actions.push({ type: "add_tag", config: { tags: [p.etiqueta], destino: "card" } });
            // Reunião não traz o card: a etiqueta vai para a ficha da pessoa.
            faz.push({ frase: EH_REUNIAO.test(a.quando) ? t("coloco na ficha da pessoa a etiqueta") : t("coloco a etiqueta"), destaque: p.etiqueta });
            break;
          case "tirar_etiqueta":
            actions.push({ type: "remove_tag", config: { tags: [p.etiqueta], destino: "card" } });
            faz.push({ frase: EH_REUNIAO.test(a.quando) ? t("tiro da ficha da pessoa a etiqueta") : t("tiro a etiqueta"), destaque: p.etiqueta });
            break;
          case "criar_tarefa": {
            const para = p.para ? pessoa(p.para) : undefined;
            if (p.para && !para) return nao(`Não existe a pessoa ${p.para}.`);
            if (!para && EH_REUNIAO.test(a.quando)) return nao("No gatilho de reunião a tarefa precisa de uma pessoa. Pergunte para quem vai.");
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
            if (EH_REUNIAO.test(a.quando)) return nao("Gatilho de reunião não troca o responsável do card. Ofereça criar uma tarefa para a pessoa.");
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
      const conditions: Array<{ field: string; op: "eq" | "neq" | "contains"; value: string }> = [];
      if (a.quando === "lead.stage_changed" && alvo) conditions.push({ field: "event.to_stage_id", op: "eq", value: alvo.id });
      if (a.quando === "lead.tag_added" && a.com_a_etiqueta) conditions.push({ field: "event.added_tags", op: "contains", value: a.com_a_etiqueta });
      // Etapa já diz o funil; nos gatilhos de tempo o funil vai no trigger_config.
      if (soNoFunil && !alvo && !EH_TEMPO(a.quando)) conditions.push({ field: "lead.pipeline_id", op: "eq", value: soNoFunil });
      if (foraDoFunil && !soNoFunil) conditions.push({ field: "lead.pipeline_id", op: "neq", value: foraDoFunil });
      const nomeDoFunil = (id: string | null) => [...c.funis.values()].find((f) => f.id === id)?.nome ?? "";
      const valePara = soNoFunil
        ? alvo
          ? null
          : t("só cards do funil {funil}").replace("{funil}", nomeDoFunil(soNoFunil))
        : foraDoFunil
          ? t("cards de qualquer funil, menos {funil}").replace("{funil}", nomeDoFunil(foraDoFunil))
          : alvo || EH_REUNIAO.test(a.quando)
            ? null
            : t("cards de todos os funis");
      const corpo = createAutomationRuleSchema.safeParse({
        name: a.nome,
        trigger_event: a.quando,
        conditions,
        actions,
        trigger_config:
          a.quando === "lead.stage_stale"
            ? { dias: a.dias, pipeline_id: alvo?.pipeline_id ?? soNoFunil, stage_id: alvo?.id ?? null, proteger_pela_agenda: true }
            : a.quando === "lead.silent_for"
              ? { dias: a.dias, direcao: "do_cliente", pipeline_id: soNoFunil, proteger_pela_agenda: true }
              : {},
      });
      if (!corpo.success) return nao(corpo.error.issues[0]?.message ?? "Automação inválida.");
      return {
        ok: true,
        acao: {
          tipo: "criar_automacao",
          corpo: corpo.data,
          rotulos: {
            quando: fraseDoGatilho(a.quando, { etapa: alvo ? `${alvo.nome} (${alvo.funil})` : undefined, etiqueta: a.com_a_etiqueta, dias: a.dias }, t),
            vale_para: valePara,
            faz,
          },
        },
      };
    }
    case "ligar_automacao": {
      const r = c.automacoes.get(a.automacao);
      if (!r) return nao(`Não existe a automação ${a.automacao}.`);
      if (r.ligada === a.ligar) return nao(`Ela já está ${a.ligar ? "ligada" : "desligada"}. Diga isso à pessoa.`);
      return {
        ok: true,
        acao: {
          tipo: "ligar_automacao",
          regra_id: r.id,
          nome: r.nome,
          ligar: a.ligar,
          retrato: r.retrato,
          regra: { trigger_event: r.regra.trigger_event, trigger_config: r.regra.trigger_config },
          descricao: descreverRegra(r, c, t),
        },
      };
    }
    case "mover_card": {
      const card = c.cards.get(a.card);
      if (!card) return nao("Use buscar_card antes e escolha um dos cards achados.");
      const para = etapa(a.etapa);
      if (!para) return nao(`Não existe a etapa ${a.etapa}.`);
      if (para.pipeline_id !== card.pipeline_id) return nao("Este card é de outro funil. Trocar de funil se faz na tela do card.");
      if (para.id === card.stage_id) return nao("O card já está nessa etapa. Diga isso à pessoa.");
      if (para.fecha === "perda") return nao("Marcar perda pede o motivo, e isso se faz na tela do card. Diga isso à pessoa.");
      const de = [...c.etapas.values()].find((e) => e.id === card.stage_id);
      return { ok: true, acao: { tipo: "mover_card", lead_id: card.id, card: nomeDoCard(card, c, t), de: { id: card.stage_id, nome: de?.nome ?? "—" }, para: { id: para.id, nome: para.nome, fecha: para.fecha } } };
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
        const lido = lerValor(campo, k.valor);
        if (!lido.ok) return nao(lido.erro);
        const atual = card.custom_fields[campo.chave] ?? null;
        if (JSON.stringify(lido.valor) === JSON.stringify(atual)) continue;
        (mudar.custom_fields ??= {})[campo.chave] = lido.valor;
        (antes.custom_fields ??= {})[campo.chave] = atual;
        // A prévia mostra o valor CONVERTIDO: é ele que fica gravado.
        linhas.push({ campo: campo.nome, de: mostrarValor(campo, atual, t), para: mostrarValor(campo, lido.valor, t) });
      }
      if (linhas.length === 0) return nao("Nada muda neste card. Diga isso à pessoa.");
      return { ok: true, acao: { tipo: "mudar_card", lead_id: card.id, card: nomeDoCard(card, c, t), mudar, antes, linhas } };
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
          ...(card ? { card: nomeDoCard(card, c, t) } : {}),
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
      const repetir = a.repetir_nos_dias?.length ? [...new Set(a.repetir_nos_dias)].sort() : null;
      if (repetir && a.marcar_todos) return nao("Marcar todos vale para uma postagem só, sem repetir.");
      const existente = a.enquete
        ? c.enquetes.find((e) => e.ativa && e.pergunta === a.enquete!.pergunta && e.opcoes.map((o) => o.valor).join("|") === a.enquete!.opcoes.join("|"))
        : undefined;
      if (a.enquete && !existente && !quem.ehAdmin) return nao("Só o administrador do escritório cria enquete nova. Diga isso à pessoa.");
      // O envio junta opções iguais e tira a que só tem emoji: a prévia mostraria uma que não sai.
      const saem = a.enquete ? opcoesParaOGrupo({ opcoes: a.enquete.opcoes.map((valor) => ({ valor })) }) : [];
      if (a.enquete && saem.length !== a.enquete.opcoes.length) return nao("Cada opção da enquete precisa ter palavras e ser diferente das outras (emoji sozinho não vale).");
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
      if (!corpo.success) return nao(corpo.error.issues[0]?.message ?? "Pedido inválido.");
      const horarios = horariosDoPedido(corpo.data, quem.agora, c.fuso);
      if (horarios.length === 0) return nao("Com esses dias, nada sairia nos próximos 60 dias. Pergunte os dias de novo.");
      if (horarios.length * grupos.length > MAX_POSTAGENS_POR_PEDIDO) return nao(`São postagens demais num pedido só (até ${MAX_POSTAGENS_POR_PEDIDO}). Proponha menos dias ou menos grupos.`);
      for (const h of horarios) {
        const recusa = recusaDoHorario(h, quem.agora, c.fuso, c.agenda_dos_grupos);
        if (recusa) return nao(`${recusa} (${quandoLegivel(h, c.fuso)})`);
      }
      return {
        ok: true,
        acao: {
          tipo: "postar_no_grupo",
          corpo: corpo.data,
          ...(a.enquete && !existente ? { enquete_nova: { codigo: codigo!, ...a.enquete } } : {}),
          grupos: grupos.map((g) => g!.nome),
          // Repetindo, a primeira vez pode não ser o dia dito: vale a primeira que sai de verdade.
          quando: quandoLegivel(horarios[0]!, c.fuso),
          repete: repetir
            ? { dias: `${repetir.map((d) => DIAS[d]).join(", ")}, ${quandoLegivel(horarios[0]!, c.fuso).split(", ")[2] ?? ""}`, vezes: horarios.length, ate: quandoLegivel(horarios.at(-1)!, c.fuso) }
            : null,
          ...(a.texto ? { texto: corpo.data.marcar_todos ? comArrobaAll(a.texto) : a.texto } : {}),
          ...(a.enquete ? { enquete: { pergunta: existente?.pergunta ?? a.enquete.pergunta, opcoes: saem } } : {}),
          chamam: existente ? existente.opcoes.filter((o) => o.chamar && !existente.so_postagem).map((o) => o.valor) : [],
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
