/**
 * QUEM JÁ TINHA VOTADO (PC-124): relê os votos guardados no arquivo de webhooks
 * e chama quem ficou de fora porque a enquete não estava cadastrada na hora.
 *
 * O pedido é uma data (`pedido-de-releitura.ts`). Quem trabalha é o cron da
 * abordagem, em porções e com tempo contado: cada rodada anda a data até o
 * último voto lido e a apaga quando não sobra nada.
 *
 * - O arquivo guarda o corpo do aviso por poucos dias (`retencao-do-arquivo.ts`);
 *   aqui o teto é `DIAS_PARA_TRAS`. Voto mais velho não volta.
 * - Vale o ÚLTIMO voto de cada pessoa em cada enquete, e só para chamar: voto
 *   antigo nunca tira ninguém da fila, nunca passa por cima de uma recusa mais
 *   nova da mesma pessoa, nem de nada que aconteceu com ela depois do voto
 *   (a fila compara com a hora em que a linha mudou).
 * - Voto que não deu para tratar agora (o canal não traduziu o número, quem
 *   postou não foi confirmado, o banco falhou) é tentado de novo, até
 *   `MAX_TENTATIVAS` passadas. Só depois disso fica para trás, com aviso no log.
 * - Passa pela mesma porta do voto na hora (`registrarVotoNaEnquete`), com as
 *   mesmas travas. Reler duas vezes não chama ninguém duas vezes: a fila tem uma
 *   linha por pessoa.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { getWahaClient } from "@/lib/waha/client";

import { pareceRecusa, type LeitorDeAdministradores } from "./enquete-vista";
import { inicioDaRecuperacao } from "./pedido-de-releitura";
import type { ConfigDaAbordagem } from "./regras";
import { lerVoto, registrarVotoNaEnquete, type DesfechoDoVoto, type OpcoesDoVoto } from "./voto";

/** Votos por rodada: cada um pode custar uma ida ao canal para traduzir o número. */
export const VOTOS_POR_RODADA = 25;
/** Passadas sobre os votos que falharam, uma por minuto (o passo do cron). */
export const MAX_TENTATIVAS = 15;
const TETO_DA_LEITURA = 1000;
const ARQUIVO = "webhook_events_log";
const COLUNAS = "id, received_at, channel_session_id, payload:payload_parsed->payload";

export interface FerramentasDoCanal {
  resolverLid?: (lid: string) => Promise<string | null>;
  lerAdministradores?: LeitorDeAdministradores;
}

/** O que dá para perguntar ao WhatsApp pelo número que viu o voto. */
export function ferramentasDoCanal(nomeDaSessao: string | null | undefined): FerramentasDoCanal {
  const client = nomeDaSessao ? getWahaClient() : null;
  if (!client || !nomeDaSessao) return {};
  return {
    resolverLid: (lid) => client.resolvePhoneForLid(nomeDaSessao, lid),
    lerAdministradores: (grupo) => client.administradoresDoGrupo(nomeDaSessao, grupo),
  };
}

interface AvisoArquivado {
  id: string;
  received_at: string;
  channel_session_id: string | null;
  payload: unknown;
}

/** O pedido como está no banco: até onde já andou, e o que ficou para tentar de novo. */
export interface PedidoDeReleitura {
  desde: string;
  /** O voto mais antigo que falhou nesta passada. */
  falhaDesde: string | null;
  tentativas: number;
}

export interface DesfechoDaRecuperacao {
  lidos: number;
  chamados: number;
  terminou: boolean;
}

/** O voto era para ser tratado e não foi: vale tentar de novo. */
function ficouParaDepois(d: DesfechoDoVoto | null): boolean {
  return d === null || (d.status === "ignorado" && (d.motivo === "sem_telefone" || d.motivo === "autor_nao_confirmado"));
}

export async function recuperarVotos(
  admin: SupabaseClient,
  p: {
    org: string;
    config: ConfigDaAbordagem;
    pedido: PedidoDeReleitura;
    agora: Date;
    segredo?: string;
    /** `Date.now()` em que esta rodada para, com o que já leu; ausente = sem teto. */
    parar?: number;
    /** Troca a conversa com o canal (testes). */
    ferramentas?: (sessaoId: string) => Promise<FerramentasDoCanal>;
  },
): Promise<DesfechoDaRecuperacao> {
  const { org, pedido } = p;
  if (!p.config.ligada || !p.config.chama_sem_cadastro) {
    await andar(admin, org, pedido.desde, null);
    return { lidos: 0, chamados: 0, terminou: true };
  }

  const avisos = await lerVotos(admin, org, inicioDaRecuperacao(p.agora, pedido.desde), TETO_DA_LEITURA);
  const votos = avisos.map((a) => lerVoto(a.payload));

  // O último voto de cada pessoa em cada enquete, e a última recusa dela em qualquer uma.
  const ultimo = new Map<string, number>();
  const recusa = new Map<string, number>();
  votos.forEach((voto, i) => {
    if (!voto) return;
    ultimo.set(`${voto.mensagem ?? voto.grupo}|${voto.quem}`, i);
    if (voto.opcoes.length > 0 && voto.opcoes.every(pareceRecusa)) recusa.set(voto.quem, i);
  });
  const daVez = [...ultimo.values()].sort((a, b) => a - b).slice(0, VOTOS_POR_RODADA);

  const ferramentasDe = memorizar(p.ferramentas ?? ((id) => ferramentasDaSessao(admin, org, id)));
  const opcoesPara = async (aviso: AvisoArquivado): Promise<OpcoesDoVoto> => ({
    ...(aviso.channel_session_id ? await ferramentasDe(aviso.channel_session_id) : {}),
    agora: p.agora,
    votoEm: new Date(aviso.received_at),
    ...(p.segredo ? { segredo: p.segredo } : {}),
  });
  const registrar = async (aviso: AvisoArquivado, releitura: boolean) =>
    registrarVotoNaEnquete(admin, { id: aviso.channel_session_id!, organization_id: org }, aviso.payload, {
      ...(await opcoesPara(aviso)),
      releitura,
    });

  const chamadas = new Set<string>();
  let falhaDesde = pedido.falhaDesde;
  let lidos = 0;
  for (const i of daVez) {
    if (p.parar !== undefined && Date.now() >= p.parar) break;
    lidos += 1;
    const aviso = avisos[i]!;
    const voto = votos[i]!;
    if (!aviso.channel_session_id || !p.config.grupos.includes(voto.grupo)) continue;
    if ((recusa.get(voto.quem) ?? -1) > i) continue;
    const d = await registrar(aviso, true);
    if (d?.status === "na_fila" && d.novas > 0) chamadas.add(voto.quem);
    if (ficouParaDepois(d)) falhaDesde = maisAntigo(falhaDesde, aviso.received_at);
  }

  // Quem foi posto na fila agora e votou de novo ENQUANTO esta rodada lia: o voto
  // na hora não achou linha nenhuma para tirar. Passa outra vez, como voto da hora.
  if (chamadas.size > 0) {
    for (const aviso of await lerVotos(admin, org, avisos[avisos.length - 1]!.received_at, 200)) {
      if (aviso.channel_session_id && chamadas.has(lerVoto(aviso.payload)?.quem ?? "")) await registrar(aviso, false);
    }
  }

  const desfecho = { lidos, chamados: chamadas.size };
  if (ultimo.size > lidos || avisos.length === TETO_DA_LEITURA) {
    const fim = lidos > 0 ? avisos[daVez[lidos - 1]!]!.received_at : avisos.length === TETO_DA_LEITURA && daVez.length === 0 ? avisos[avisos.length - 1]!.received_at : null;
    if (fim) await andar(admin, org, pedido.desde, { desde: fim, falhaDesde, tentativas: pedido.tentativas });
    return { ...desfecho, terminou: false };
  }
  if (falhaDesde && pedido.tentativas + 1 < MAX_TENTATIVAS) {
    const recomeco = new Date(new Date(falhaDesde).getTime() - 1).toISOString();
    await andar(admin, org, pedido.desde, { desde: recomeco, falhaDesde: null, tentativas: pedido.tentativas + 1 });
    return { ...desfecho, terminou: false };
  }
  if (falhaDesde) logger.warn("abordagem-de-grupo: votos antigos ficaram sem chamada depois de todas as tentativas", { organization_id: org });
  await andar(admin, org, pedido.desde, null);
  return { ...desfecho, terminou: true };
}

async function lerVotos(admin: SupabaseClient, org: string, desde: string, teto: number): Promise<AvisoArquivado[]> {
  const { data, error } = await admin
    .from(ARQUIVO)
    .select(COLUNAS)
    .eq("organization_id", org)
    .eq("event_type", "poll.vote")
    .gt("received_at", desde)
    .order("received_at", { ascending: true })
    .limit(teto);
  if (error) throw new Error(`votos do arquivo ilegíveis (${error.code ?? "sem_codigo"})`);
  return (data ?? []) as unknown as AvisoArquivado[];
}

function maisAntigo(a: string | null, b: string): string {
  return a && new Date(a).getTime() <= new Date(b).getTime() ? a : b;
}

/** Anda o pedido só se ele ainda é o que esta rodada leu: um pedido novo não se perde. */
async function andar(admin: SupabaseClient, org: string, de: string, para: PedidoDeReleitura | null): Promise<void> {
  const { error } = await admin
    .from("abordagem_grupo_config")
    .update({
      recuperar_votos_desde: para?.desde ?? null,
      recuperar_votos_falha_desde: para?.falhaDesde ?? null,
      recuperar_votos_tentativas: para?.tentativas ?? 0,
    })
    .eq("organization_id", org)
    .eq("recuperar_votos_desde", de);
  if (error) logger.warn("abordagem-de-grupo: não andei a releitura dos votos", { organization_id: org, error: error.message });
}

async function ferramentasDaSessao(admin: SupabaseClient, org: string, sessaoId: string): Promise<FerramentasDoCanal> {
  const { data } = await admin
    .from("channel_sessions")
    .select("waha_session_name")
    .eq("organization_id", org)
    .eq("id", sessaoId)
    .maybeSingle();
  return ferramentasDoCanal((data as { waha_session_name: string | null } | null)?.waha_session_name ?? null);
}

function memorizar<T>(f: (id: string) => Promise<T>): (id: string) => Promise<T> {
  const feitos = new Map<string, Promise<T>>();
  return (id) => {
    const pronto = feitos.get(id) ?? f(id);
    feitos.set(id, pronto);
    return pronto;
  };
}
