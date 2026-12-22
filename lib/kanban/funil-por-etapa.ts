/**
 * O FUNIL ABRE COM POUCOS CARDS POR ETAPA (PC-096) — a chave por organização e
 * as contas puras do quadro em recorte.
 *
 * ─── A chave ────────────────────────────────────────────────────────────────
 *
 * Mora em `organizations.settings.funil_por_etapa` (`{ ligado: boolean }`) e
 * nasce DESLIGADA. Desligada, o quadro lê e mostra todos os cards, na ordem de
 * `position_in_stage`, como antes: a rota nem olha para nada daqui.
 *
 * ─── Ligada ─────────────────────────────────────────────────────────────────
 *
 * Cada etapa abre com `CARDS_POR_ETAPA` cards e um "ver mais". Os cards são os
 * mais RECENTES (quem chegou na etapa ou respondeu por último), porque quem
 * chega entra no fim da etapa e os primeiros por posição esconderiam justamente
 * quem acabou de chegar. O cabeçalho continua com o total e a soma da etapa
 * inteira, que vêm prontos do banco (`fn_funil_abertura`, migration 9062).
 *
 * Filtro, busca, calendário, exportação e "Novo lead" pedem o funil INTEIRO:
 * nenhum deles pode responder só sobre o que está à vista.
 *
 * Arquivo puro (sem banco e sem React): a rota, a página e o quadro leem daqui.
 */
import { z } from "zod";

import type { BoardData, RecorteDoQuadro, ResumoDaEtapa } from "@/lib/kanban/types";
import { MOEDA_PADRAO } from "@/lib/money";
import type { Lead } from "@/lib/types/leads";

/** Quantos cards cada etapa mostra ao abrir, e quantos cada "ver mais" acrescenta. */
export const CARDS_POR_ETAPA = 15;

/** O limite que quer dizer "todos". Número, e não `null`, porque vai para o SQL. */
export const TODOS_OS_CARDS = 1_000_000;

export const funilPorEtapaSchema = z.strictObject({ ligado: z.boolean() });
export type ConfigFunilPorEtapa = z.infer<typeof funilPorEtapaSchema>;

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configFunilPorEtapa(settings: unknown): ConfigFunilPorEtapa {
  const bruto = (settings as { funil_por_etapa?: unknown } | null | undefined)?.funil_por_etapa;
  const lido = funilPorEtapaSchema.safeParse(bruto);
  return lido.success ? lido.data : { ligado: false };
}

/** O que a tela pede à rota. `null` = quadro de sempre (a chave está desligada). */
export interface PedidoDoQuadro {
  /** O funil inteiro (filtro, busca, calendário, exportação). */
  inteiro: boolean;
  /** etapa → quantos cards, de quem clicou em "ver mais". */
  limites: Readonly<Record<string, number>>;
  /** Cards que não podem faltar: o do pop-up aberto e o do link direto. */
  incluir: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Teto de cards a mais numa etapa: acima disto a pessoa quer o funil inteiro. */
const TETO_POR_ETAPA = 5_000;
const TETO_DE_INCLUIDOS = 20;

/** A query string do pedido. Vazia com a chave desligada: a URL de sempre. */
export function paramsDoPedido(pedido: PedidoDoQuadro | null): string {
  if (!pedido) return "";
  const p = new URLSearchParams({ por_etapa: String(CARDS_POR_ETAPA) });
  if (pedido.inteiro) {
    p.set("inteiro", "1");
  } else {
    const mais = Object.entries(pedido.limites).filter(([, n]) => n > CARDS_POR_ETAPA);
    if (mais.length > 0) p.set("mais", mais.map(([etapa, n]) => `${etapa}:${n}`).join(","));
  }
  if (pedido.incluir.length > 0) p.set("incluir", pedido.incluir.join(","));
  return `?${p.toString()}`;
}

export interface RecortePedido {
  porEtapa: number;
  inteiro: boolean;
  mais: Record<string, number>;
  incluir: string[];
}

/**
 * Lê o pedido na rota. `null` = quadro de sempre.
 *
 * O que vem da URL vai para um `::integer` e um `uuid[]` no banco: aqui só passa
 * o que tem a forma certa, e o resto é ignorado — um "ver mais" torto não pode
 * derrubar o quadro inteiro com 500.
 */
export function lerPedido(params: URLSearchParams): RecortePedido | null {
  const porEtapa = Number(params.get("por_etapa"));
  if (!Number.isInteger(porEtapa) || porEtapa < 1 || porEtapa > TETO_POR_ETAPA) return null;
  const mais: Record<string, number> = {};
  for (const par of (params.get("mais") ?? "").split(",")) {
    const [etapa, n] = par.split(":");
    const limite = Number(n);
    if (etapa && UUID.test(etapa) && Number.isInteger(limite) && limite > 0) {
      mais[etapa.toLowerCase()] = Math.min(limite, TETO_POR_ETAPA);
    }
  }
  const incluir = (params.get("incluir") ?? "")
    .split(",")
    .filter((id) => UUID.test(id))
    .slice(0, TETO_DE_INCLUIDOS);
  return { porEtapa, inteiro: params.get("inteiro") === "1", mais, incluir };
}

/** O mais recente em cima. Empate pelo id, a mesma régua do banco. */
export function porRecencia(a: Lead, b: Lead): number {
  const ta = a.recente_em ?? "";
  const tb = b.recente_em ?? "";
  if (ta !== tb) {
    // Compara o INSTANTE: o banco devolve com fuso e microssegundos, e o card
    // movido agora ganha `toISOString()` — como texto os dois não se comparam.
    const d = Date.parse(tb) - Date.parse(ta);
    if (Number.isFinite(d) && d !== 0) return d;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Os cards que a tela mostra: os `limite` mais recentes de cada etapa. */
export function idsAVista(leads: readonly Lead[], limites: Readonly<Record<string, number>>): Set<string> {
  const porEtapa = new Map<string, Lead[]>();
  for (const l of leads) porEtapa.set(l.stage_id, [...(porEtapa.get(l.stage_id) ?? []), l]);
  const ids = new Set<string>();
  for (const [etapa, lista] of porEtapa) {
    for (const l of lista.sort(porRecencia).slice(0, limites[etapa] ?? CARDS_POR_ETAPA)) ids.add(l.id);
  }
  return ids;
}

const VAZIA: ResumoDaEtapa = { total: 0, ultima_posicao: null, moedas: [] };

/** A posição de quem entra na etapa: depois do último card da etapa INTEIRA. */
export function posicaoDeChegada(recorte: RecorteDoQuadro, etapaId: string): number {
  const ultima = recorte.etapas[etapaId]?.ultima_posicao;
  return ultima == null ? 1000 : Number(ultima) + 1000;
}

function somar(resumo: ResumoDaEtapa, lead: Lead, sinal: 1 | -1): ResumoDaEtapa {
  const total = Math.max(0, resumo.total + sinal);
  if (lead.value_cents == null) return { ...resumo, total };
  const moeda = lead.currency ?? MOEDA_PADRAO;
  const valor = lead.value_cents * sinal;
  const existe = resumo.moedas.some((m) => m.moeda === moeda);
  const moedas = existe
    ? resumo.moedas.map((m) =>
        m.moeda === moeda ? { ...m, soma: m.soma + valor, com_valor: m.com_valor + sinal } : m,
      )
    : [...resumo.moedas, { moeda, soma: valor, com_valor: 1, ponderado: null }];
  return { ...resumo, total, moedas: moedas.filter((m) => m.com_valor > 0) };
}

/**
 * O movimento otimista do card, antes de o servidor responder.
 *
 * Sem recorte é a troca de sempre (etapa e posição). Com recorte, o card que
 * mudou de etapa passa a ser o mais recente do destino, e os dois cabeçalhos
 * andam junto: o total vem do banco, e sem isto ele ficaria errado até a
 * releitura. O ponderado não é refeito aqui — a releitura o traz.
 */
export function moverNoQuadro(
  board: BoardData,
  mov: { leadId: string; stageId: string; positionInStage: number },
  agora: Date = new Date(),
): BoardData {
  const lead = board.leads.find((l) => l.id === mov.leadId);
  const trocouDeEtapa = lead !== undefined && lead.stage_id !== mov.stageId;
  const recorte = board.recorte;
  const leads = board.leads.map((l) =>
    l.id === mov.leadId
      ? {
          ...l,
          stage_id: mov.stageId,
          position_in_stage: mov.positionInStage,
          ...(recorte && trocouDeEtapa ? { recente_em: agora.toISOString() } : {}),
        }
      : l,
  );
  if (!recorte || !lead || !trocouDeEtapa) return { ...board, leads };
  const destino = recorte.etapas[mov.stageId] ?? VAZIA;
  return {
    ...board,
    leads,
    recorte: {
      ...recorte,
      etapas: {
        ...recorte.etapas,
        [lead.stage_id]: somar(recorte.etapas[lead.stage_id] ?? VAZIA, lead, -1),
        [mov.stageId]: { ...somar(destino, lead, 1), ultima_posicao: mov.positionInStage },
      },
    },
  };
}
