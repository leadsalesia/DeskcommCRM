/**
 * O ENVIO DA AGENDA DOS GRUPOS (PC-092, fase 1): uma rodada do cron `agenda-dos-grupos`.
 *
 *   0. ARRUMAÇÃO: postagem presa em `enviando` há mais de `ENVIANDO_PRESO_MIN`
 *      vira `falhou` (nunca reenvia: postagem em dobro no grupo é pior que
 *      nenhuma).
 *   1. As vencidas (`agendada`, `enviar_em` ≤ agora), das mais antigas para as
 *      mais novas, até `TETO_POR_RODADA`.
 *   2. Organização parada ou com a chave desligada: a postagem espera. Vencida
 *      há mais de `ATRASO_MAXIMO_MIN` (a chave ficou desligada, o servidor
 *      ficou fora): `falhou` com o motivo, para não despejar postagens velhas
 *      todas de uma vez no grupo.
 *   3. REIVINDICA (`agendada → enviando`, compare-and-set) antes de qualquer
 *      chamada: duas rodadas sobrepostas nunca mandam a mesma postagem duas vezes.
 *   4. Sai pelo número de QR da postagem: texto como texto; enquete com a
 *      pergunta e as opções do cadastro, uma resposta só. A postagem programada
 *      com `marcar_todos` marca o grupo inteiro (PC-102) e leva o "@all" escrito
 *      (PC-103); as outras, ninguém. `abrir_grupo` e `fechar_grupo` (PC-108) não
 *      mandam mensagem: mudam quem escreve no grupo. O fechamento sai também fora
 *      da janela e, se falhar, tenta de novo por alguns minutos.
 *
 * Cada envio e cada falha é auditado na organização, só com a forma (tipo), nunca
 * o conteúdo. Rodada sem efeito não audita nada.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit as auditReal } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";
import { getWahaClient } from "@/lib/waha/client";
import { wahaSendPlanFor } from "@/lib/waha/media-send";
import { bareWaMessageId } from "@/lib/waha/message-id";

import { lerEnquetes, type EnqueteCadastrada } from "../atendimento-externo/enquete";
import { canalDesativado } from "../desativado";
import { fusoValido } from "@/lib/tempo/fusos";
import { assinarParaEnvio, caminhoDaOrganizacao } from "./midia";
import {
  comArrobaAll,
  dentroDaJanelaDaAgenda,
  ENVIANDO_PRESO_MIN,
  FUSO_PADRAO,
  horarioDoTipo,
  lerConfig,
  mudaQuemEscreve,
  numeroPostaNaAgenda,
  opcoesParaOGrupo,
  podeMarcarTodos,
  semDigitosLongos,
} from "./regras";

const TABELA = "agenda_grupos_postagens";
/** Postagens ENVIADAS por rodada (o cron roda a cada minuto, com 45 s). */
export const TETO_POR_RODADA = 8;
/** Linhas vencidas lidas por rodada: as que esperam (chave desligada) não ocupam a vez das outras. */
export const LEITURA_POR_RODADA = 200;
/** Espaço entre dois envios da rodada (anti-banimento: 1,5 s + até 1 s de variação). */
export const ESPACO_ENTRE_ENVIOS_MS = 1_500;
/** Vencida há mais que isto: não sai mais. */
export const ATRASO_MAXIMO_MIN = 120;
/**
 * O fechamento que falha tenta de novo, a cada rodada, até este atraso. É a única
 * exceção ao "nunca reenvia": fechar duas vezes dá no mesmo que uma, e uma queda
 * de instantes deixaria o grupo aberto a noite inteira.
 */
export const RETOMAR_FECHAMENTO_MIN = 10;

/** O pedaço do cliente do WhatsApp por QR que a agenda usa. */
export interface ClienteDosGrupos {
  sendMessage(
    session: string,
    chatId: string,
    text: string,
    replyTo?: string | null,
    opcoes?: { marcarTodos?: boolean },
  ): Promise<unknown>;
  sendPoll(session: string, chatId: string, pergunta: string, opcoes: readonly string[]): Promise<unknown>;
  sendMedia(session: string, chatId: string, plan: { endpoint: string; payload: Record<string, unknown> }): Promise<unknown>;
  definirQuemEscreve(session: string, chatId: string, soAdministradores: boolean): Promise<void>;
}

export interface DepsDaAgenda {
  agora?: () => Date;
  /** A pausa entre envios (os testes passam uma que não espera). */
  esperar?: (ms: number) => Promise<void>;
  cliente?: ClienteDosGrupos | null;
  /** Assina o link do arquivo (testes trocam). */
  assinar?: (caminho: string) => Promise<string>;
  audit?: typeof auditReal;
}

export interface ResumoDaAgenda {
  enviadas: number;
  falhas: number;
  esperando: number;
  arrumadas: number;
}

interface Vencida {
  id: string;
  organization_id: string;
  channel_session_id: string | null;
  group_chat_id: string;
  tipo: string;
  texto: string | null;
  enquete_codigo: string | null;
  midia_path?: string | null;
  midia_mime?: string | null;
  nome_arquivo?: string | null;
  legenda?: string | null;
  marcar_todos?: boolean | null;
  enviar_em: string;
  /** Em linha ainda agendada: o motivo da tentativa de fechamento que falhou. */
  erro?: string | null;
}

/** O id da mensagem que o WhatsApp devolve no envio (a resposta e a reação apontam para ele). */
export function idDaMensagemEnviada(resposta: unknown): string | null {
  if (!resposta || typeof resposta !== "object") return null;
  const r = resposta as Record<string, unknown>;
  const candidatos: unknown[] = [r.id, (r.key as Record<string, unknown> | undefined)?.id, (r._data as Record<string, unknown> | undefined)?.id];
  for (const c of candidatos) {
    if (typeof c === "string" && c.length > 0) return c.slice(0, 200);
    if (c && typeof c === "object") {
      const o = c as Record<string, unknown>;
      if (typeof o._serialized === "string") return o._serialized.slice(0, 200);
      if (typeof o.id === "string") return o.id.slice(0, 200);
    }
  }
  return null;
}

/** O id curto (o que vem depois do último "_"), para casar a citação e a reação com a postagem. */
export function idCurto(id: string): string {
  return bareWaMessageId(id);
}

/**
 * Por que o grupo não abriu ou não fechou, para quem vai conferir. Só a recusa
 * manda olhar o administrador; com o WhatsApp fora do ar ou sem resposta a tempo,
 * a mudança PODE ter acontecido, e a frase manda olhar o grupo.
 */
export function fraseDoAcesso(err: unknown, fechar: boolean): string {
  const causa = err instanceof Error ? err.message : String(err);
  if (/^waha_group_access_(500|recusado)$/.test(causa)) {
    return `O WhatsApp não aceitou ${fechar ? "fechar" : "abrir"} o grupo. Confira se o número está conectado e é administrador dele (${causa}).`;
  }
  const detalhe = causa.startsWith("waha_timeout") ? "sem resposta a tempo" : causa;
  return `Não consegui falar com o WhatsApp (${detalhe}). Confira no celular se o grupo ${fechar ? "fechou" : "abriu"}.`;
}

const KIND_DO_TIPO: Record<string, string> = { audio: "audio", imagem: "image", video: "video", documento: "file" };

async function terminar(
  admin: SupabaseClient,
  linha: Vencida,
  status: "enviada" | "falhou" | "agendada",
  erro: string | null,
  agora: Date,
  mensagemId: string | null = null,
): Promise<void> {
  const { error } = await admin
    .from(TABELA)
    .update({
      status,
      erro,
      enviada_em: status === "enviada" ? agora.toISOString() : null,
      ...(mensagemId ? { mensagem_id: idCurto(mensagemId) } : {}),
    })
    .eq("id", linha.id)
    .eq("organization_id", linha.organization_id)
    .eq("status", "enviando");
  if (error) {
    logger.warn("agenda-dos-grupos: não gravei o desfecho da postagem", {
      organization_id: linha.organization_id,
      status,
      error: error.message,
    });
  }
}

/** Uma rodada inteira. Não lança por postagem. */
export async function rodadaDaAgenda(admin: SupabaseClient, deps: DepsDaAgenda = {}): Promise<ResumoDaAgenda> {
  const agora = deps.agora?.() ?? new Date();
  const registrar = deps.audit ?? auditReal;
  const resumo: ResumoDaAgenda = { enviadas: 0, falhas: 0, esperando: 0, arrumadas: 0 };

  // 0. Presas no envio: falhou, sem reenvio.
  const limitePreso = new Date(agora.getTime() - ENVIANDO_PRESO_MIN * 60_000).toISOString();
  const { data: presas } = await admin
    .from(TABELA)
    .update({ status: "falhou", erro: "O envio foi interrompido; a postagem não foi reenviada." })
    .eq("status", "enviando")
    .lt("reivindicada_em", limitePreso)
    .select("id, organization_id");
  const presasPorOrg = new Map<string, number>();
  for (const p of (presas ?? []) as Array<{ organization_id: string }>) {
    presasPorOrg.set(p.organization_id, (presasPorOrg.get(p.organization_id) ?? 0) + 1);
  }
  for (const [org, n] of presasPorOrg) {
    resumo.arrumadas += n;
    void registrar({ action: "grupo.agenda_arrumada", organizationId: org, resourceType: TABELA, metadata: { presas: n } });
  }

  // 1. As vencidas.
  const { data: vencidas, error } = await admin
    .from(TABELA)
    .select(
      "id, organization_id, channel_session_id, group_chat_id, tipo, texto, enquete_codigo, midia_path, midia_mime, nome_arquivo, legenda, marcar_todos, enviar_em, erro",
    )
    .eq("status", "agendada")
    .lte("enviar_em", agora.toISOString())
    .order("enviar_em", { ascending: true })
    .limit(LEITURA_POR_RODADA);
  if (error) throw new Error(`agenda_leitura: ${error.message}`);
  // Quem já tentou e falhou vai para o fim: a nova tentativa não toma a vez de quem ainda não saiu.
  const linhas = ((vencidas ?? []) as Vencida[]).sort((a, b) => Number(!!a.erro) - Number(!!b.erro));
  if (linhas.length === 0) return resumo;

  const orgs = [...new Set(linhas.map((l) => l.organization_id))];
  const paradas = new Set(await idsDeOrgsParadas(admin));
  const { data: configs } = await admin.from("agenda_grupos_config").select("*").in("organization_id", orgs);
  const configDe = new Map(
    ((configs ?? []) as Array<{ organization_id: string }>).map((c) => [c.organization_id, lerConfig(c)]),
  );
  const { data: orgsLidas } = await admin.from("organizations").select("id, timezone").in("id", orgs);
  const fusoDe = new Map(
    ((orgsLidas ?? []) as Array<{ id: string; timezone: string | null }>).map((o) => [o.id, fusoValido(o.timezone ?? "") ? o.timezone! : FUSO_PADRAO]),
  );
  const enquetesDe = new Map<string, EnqueteCadastrada[]>();
  const cliente = deps.cliente === undefined ? getWahaClient() : deps.cliente;
  const esperar = deps.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let tentativas = 0;

  for (const linha of linhas) {
    if (tentativas >= TETO_POR_RODADA) break;
    const org = linha.organization_id;
    const atrasoMin = (agora.getTime() - new Date(linha.enviar_em).getTime()) / 60_000;
    const cfg = configDe.get(org);
    // A janela e os dias são reconferidos AGORA: a postagem das 19h50 com o
    // cron atrasado, ou a janela estreitada depois de agendar, não sai fora do horário.
    const podeSair =
      !paradas.has(org) && cfg?.ligada === true && dentroDaJanelaDaAgenda(agora, fusoDe.get(org) ?? FUSO_PADRAO, horarioDoTipo(cfg, linha.tipo));

    if (!podeSair && atrasoMin <= ATRASO_MAXIMO_MIN) {
      resumo.esperando += 1;
      continue;
    }

    // 3. Reivindica antes de qualquer chamada.
    const { data: pega } = await admin
      .from(TABELA)
      .update({ status: "enviando", reivindicada_em: agora.toISOString() })
      .eq("id", linha.id)
      .eq("organization_id", org)
      .eq("status", "agendada")
      .select("id")
      .maybeSingle();
    if (!pega) continue;
    if (tentativas > 0) await esperar(ESPACO_ENTRE_ENVIOS_MS + Math.floor(Math.random() * 1_000));
    tentativas += 1;

    const falhar = async (motivo: string) => {
      if (linha.tipo === "fechar_grupo" && atrasoMin <= RETOMAR_FECHAMENTO_MIN) {
        await terminar(admin, linha, "agendada", semDigitosLongos(motivo), agora);
        resumo.esperando += 1;
        return;
      }
      await terminar(admin, linha, "falhou", semDigitosLongos(motivo), agora);
      resumo.falhas += 1;
      void registrar({
        action: "grupo.agenda_postagem_falhou",
        organizationId: org,
        resourceType: TABELA,
        resourceId: linha.id,
        metadata: { tipo: linha.tipo, motivo: semDigitosLongos(motivo).slice(0, 120) },
      });
    };

    if (atrasoMin > ATRASO_MAXIMO_MIN) {
      await falhar("Passou do horário sem sair (agenda desligada, fora da janela ou empresa parada); não foi enviada atrasada.");
      continue;
    }

    try {
      if (!cliente) throw new Error("O WhatsApp por QR não está configurado nesta instalação.");
      if (!linha.channel_session_id) throw new Error("O número desta postagem foi removido.");
      const { data: sessao } = await admin
        .from("channel_sessions")
        .select("id, provider, waha_session_name, status, metadata")
        .eq("id", linha.channel_session_id)
        .eq("organization_id", org)
        .is("archived_at", null)
        .maybeSingle();
      const s = sessao as {
        provider: string;
        waha_session_name: string | null;
        status: string | null;
        metadata: unknown;
      } | null;
      if (!s || !numeroPostaNaAgenda(s.provider) || !s.waha_session_name) {
        throw new Error("O número desta postagem não está conectado por QR nesta empresa.");
      }
      if (canalDesativado(s.metadata)) throw new Error("O número está pausado pela equipe.");
      if (s.status !== "WORKING") throw new Error("O número está desconectado.");
      // O grupo precisa CONTINUAR ligado neste número (pode ter sido desligado depois de agendar).
      const { data: grupoLigado } = await admin
        .from("channel_session_groups")
        .select("id")
        .eq("organization_id", org)
        .eq("channel_session_id", linha.channel_session_id)
        .eq("group_chat_id", linha.group_chat_id)
        .eq("enabled", true)
        .maybeSingle();
      if (!grupoLigado) throw new Error("O grupo foi desligado neste número.");

      let resposta: unknown = null;
      // PC-102: marcar o grupo inteiro só na postagem que pediu, e só no tipo que sabe marcar.
      const marcarTodos = linha.marcar_todos === true && podeMarcarTodos(linha.tipo);
      if (linha.tipo === "texto") {
        if (!linha.texto) throw new Error("Postagem sem texto.");
        resposta = marcarTodos
          ? await cliente.sendMessage(s.waha_session_name, linha.group_chat_id, comArrobaAll(linha.texto), null, { marcarTodos })
          : await cliente.sendMessage(s.waha_session_name, linha.group_chat_id, linha.texto);
      } else if (linha.tipo === "enquete") {
        if (!enquetesDe.has(org)) enquetesDe.set(org, await lerEnquetes(admin, org));
        const enquete = enquetesDe.get(org)!.find((e) => e.codigo === linha.enquete_codigo && e.ativa);
        if (!enquete) throw new Error("A enquete não está cadastrada ou foi desativada.");
        const opcoes = opcoesParaOGrupo(enquete);
        if (opcoes.length < 2) throw new Error("A enquete precisa de ao menos duas opções.");
        resposta = await cliente.sendPoll(s.waha_session_name, linha.group_chat_id, enquete.pergunta, opcoes);
      } else if (KIND_DO_TIPO[linha.tipo]) {
        // A mídia: o link é assinado AGORA (a postagem pode ter sido programada há semanas),
        // e só de arquivo da pasta da agenda desta organização.
        if (!linha.midia_path || !linha.midia_mime) throw new Error("Postagem sem arquivo.");
        if (!caminhoDaOrganizacao(linha.midia_path, org)) throw new Error("O arquivo não é desta organização.");
        const url = await (deps.assinar ?? ((c: string) => assinarParaEnvio(admin, c)))(linha.midia_path);
        const plano = wahaSendPlanFor(KIND_DO_TIPO[linha.tipo]!, {
          url,
          mime: linha.midia_mime,
          filename: linha.nome_arquivo ?? undefined,
          caption: linha.tipo === "audio" ? undefined : marcarTodos ? comArrobaAll(linha.legenda) : (linha.legenda ?? undefined),
          marcarTodos,
        });
        resposta = await cliente.sendMedia(s.waha_session_name, linha.group_chat_id, plano);
      } else if (mudaQuemEscreve(linha.tipo)) {
        const fechar = linha.tipo === "fechar_grupo";
        await cliente.definirQuemEscreve(s.waha_session_name, linha.group_chat_id, fechar).catch((err: unknown) => {
          throw new Error(fraseDoAcesso(err, fechar));
        });
      } else {
        throw new Error("Tipo de postagem desconhecido.");
      }

      await terminar(admin, linha, "enviada", null, agora, idDaMensagemEnviada(resposta));
      resumo.enviadas += 1;
      void registrar({
        action: "grupo.agenda_postagem_enviada",
        organizationId: org,
        resourceType: TABELA,
        resourceId: linha.id,
        metadata: { tipo: linha.tipo, ...(marcarTodos ? { marcar_todos: true } : {}) },
      });
    } catch (err) {
      const motivo = err instanceof Error ? err.message : String(err);
      logger.warn("agenda-dos-grupos: postagem falhou", { organization_id: org, erro: semDigitosLongos(motivo) });
      await falhar(motivo);
    }
  }
  return resumo;
}
