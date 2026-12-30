/**
 * QUEM JÁ TINHA VOTADO (PC-124): relê os votos guardados no arquivo de webhooks
 * e chama quem ficou de fora porque a enquete não estava cadastrada na hora.
 *
 * O pedido é uma data em `abordagem_grupo_config.recuperar_votos_desde`, gravada
 * pelas rotas quando a empresa liga a chave, cadastra uma enquete ou troca uma
 * opção para "chamar". Quem trabalha é o cron da abordagem, em porções: cada
 * rodada anda a data até o último voto lido e a apaga quando não sobra nada.
 *
 * - O arquivo guarda o corpo do aviso por poucos dias (`retencao-do-arquivo.ts`);
 *   aqui o teto é `DIAS_PARA_TRAS`. Voto mais velho não volta.
 * - Vale o ÚLTIMO voto de cada pessoa em cada enquete, e só para chamar: voto
 *   antigo nunca tira ninguém da fila.
 * - Passa pela mesma porta do voto na hora (`registrarVotoNaEnquete`), com as
 *   mesmas travas. Reler duas vezes não chama ninguém duas vezes: a fila tem uma
 *   linha por pessoa.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { getWahaClient } from "@/lib/waha/client";

import { guardarVista, lerEnquetePostada, postadaPelaAgenda, type LeitorDeAdministradores } from "./enquete-vista";
import type { ConfigDaAbordagem } from "./regras";
import { lerVoto, registrarVotoNaEnquete, type OpcoesDoVoto } from "./voto";

export const DIAS_PARA_TRAS = 7;
/** Votos por rodada: cada um pode custar uma ida ao canal para traduzir o número. */
export const VOTOS_POR_RODADA = 25;
const TETO_DA_LEITURA = 1000;
const ARQUIVO = "webhook_events_log";

/**
 * A data do pedido, nunca antes do que o arquivo ainda guarda. A que veio do
 * banco volta como texto, inteira: passar por `Date` cortaria os microssegundos
 * e a rodada seguinte leria de novo o último voto da anterior.
 */
export function inicioDaRecuperacao(agora: Date, desde?: string): string {
  const piso = agora.getTime() - DIAS_PARA_TRAS * 86_400_000;
  return desde && new Date(desde).getTime() > piso ? desde : new Date(piso).toISOString();
}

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

export interface DesfechoDaRecuperacao {
  lidos: number;
  chamados: number;
  terminou: boolean;
}

export async function recuperarVotos(
  admin: SupabaseClient,
  p: {
    org: string;
    config: ConfigDaAbordagem;
    desde: string;
    agora: Date;
    segredo?: string;
    /** Troca a conversa com o canal (testes). */
    ferramentas?: (sessaoId: string) => Promise<FerramentasDoCanal>;
  },
): Promise<DesfechoDaRecuperacao> {
  const { org, desde } = p;
  if (!p.config.ligada || !p.config.chama_sem_cadastro) {
    await andar(admin, org, desde, null);
    return { lidos: 0, chamados: 0, terminou: true };
  }

  const { data, error } = await admin
    .from(ARQUIVO)
    .select("id, received_at, channel_session_id, payload:payload_parsed->payload")
    .eq("organization_id", org)
    .eq("event_type", "poll.vote")
    .gt("received_at", inicioDaRecuperacao(p.agora, desde))
    .order("received_at", { ascending: true })
    .limit(TETO_DA_LEITURA);
  if (error) throw new Error(`votos do arquivo ilegíveis (${error.code ?? "sem_codigo"})`);
  const avisos = (data ?? []) as unknown as AvisoArquivado[];

  // O último voto de cada pessoa em cada enquete, e em que posição ele está.
  const ultimo = new Map<string, number>();
  avisos.forEach((a, i) => {
    const voto = lerVoto(a.payload);
    if (voto) ultimo.set(`${voto.mensagem ?? voto.grupo}|${voto.quem}`, i);
  });
  const daVez = [...ultimo.values()].sort((a, b) => a - b).slice(0, VOTOS_POR_RODADA);

  const ferramentasDe = memorizar(p.ferramentas ?? ((id) => ferramentasDaSessao(admin, org, id)));
  const relidas = new Set<string>();
  let chamados = 0;
  for (const i of daVez) {
    const aviso = avisos[i]!;
    if (!aviso.channel_session_id) continue;
    const ferramentas = await ferramentasDe(aviso.channel_session_id);
    const mensagem = lerVoto(aviso.payload)?.mensagem;
    if (mensagem && !relidas.has(mensagem)) {
      relidas.add(mensagem);
      await relerEnquete(admin, { org, config: p.config, mensagem, sessaoId: aviso.channel_session_id, agora: p.agora, ferramentas });
    }
    const opcoes: OpcoesDoVoto = {
      ...ferramentas,
      agora: p.agora,
      votoEm: new Date(aviso.received_at),
      soChamar: true,
      ...(p.segredo ? { segredo: p.segredo } : {}),
    };
    const d = await registrarVotoNaEnquete(admin, { id: aviso.channel_session_id, organization_id: org }, aviso.payload, opcoes);
    if (d?.status === "na_fila") chamados += d.novas;
  }

  const sobrou = ultimo.size > daVez.length || avisos.length === TETO_DA_LEITURA;
  const fim = daVez.length > 0 ? avisos[daVez[daVez.length - 1]!]!.received_at : avisos[avisos.length - 1]?.received_at;
  const terminou = !sobrou || !fim;
  await andar(admin, org, desde, terminou ? null : fim);
  return { lidos: daVez.length, chamados, terminou };
}

/** Anda a data só se ela ainda é a que esta rodada leu: um pedido novo não se perde. */
async function andar(admin: SupabaseClient, org: string, de: string, para: string | null): Promise<void> {
  const { error } = await admin
    .from("abordagem_grupo_config")
    .update({ recuperar_votos_desde: para })
    .eq("organization_id", org)
    .eq("recuperar_votos_desde", de);
  if (error) logger.warn("abordagem-de-grupo: não andei a releitura dos votos", { organization_id: org, error: error.message });
}

/** Marca o pedido de reler os votos guardados. Quem relê é o cron. */
export async function pedirRecuperacao(admin: SupabaseClient, org: string, agora: Date, desde?: string): Promise<boolean> {
  const { error } = await admin
    .from("abordagem_grupo_config")
    .update({ recuperar_votos_desde: inicioDaRecuperacao(agora, desde) })
    .eq("organization_id", org)
    .eq("ligada", true)
    .eq("chama_sem_cadastro", true);
  if (error) logger.warn("abordagem-de-grupo: não marquei a releitura dos votos", { organization_id: org, error: error.message });
  return !error;
}

/**
 * A mensagem original da enquete, ainda no arquivo: dá à linha a pergunta e as
 * opções em que ninguém votou. Sem ela, a linha nasce do voto. Nunca lança.
 */
async function relerEnquete(
  admin: SupabaseClient,
  p: { org: string; config: ConfigDaAbordagem; mensagem: string; sessaoId: string; agora: Date; ferramentas: FerramentasDoCanal },
): Promise<void> {
  try {
    const { data } = await admin
      .from(ARQUIVO)
      .select("id, payload:payload_parsed->payload")
      .eq("organization_id", p.org)
      .eq("provider", "waha")
      .eq("external_id", p.mensagem)
      .in("event_type", ["message", "message.any"])
      .limit(1)
      .maybeSingle();
    const enquete = lerEnquetePostada((data as { payload?: unknown } | null)?.payload);
    if (!enquete || !p.config.grupos.includes(enquete.grupo)) return;
    if (await postadaPelaAgenda(admin, p.org, enquete.grupo, enquete.mensagem)) return;
    await guardarVista(admin, {
      org: p.org,
      sessaoId: p.sessaoId,
      enquete,
      agora: p.agora,
      lerAdministradores: p.ferramentas.lerAdministradores,
    });
  } catch (err) {
    logger.warn("abordagem-de-grupo: enquete antiga não relida", {
      organization_id: p.org,
      error: err instanceof Error ? err.message : String(err),
    });
  }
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
