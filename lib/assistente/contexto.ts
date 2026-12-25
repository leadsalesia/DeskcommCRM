/**
 * PC-107 — o que o assistente sabe do escritório antes de responder: funis,
 * etapas, campos, equipe, números, grupos, enquetes e automações. Cada item ganha
 * um apelido curto (`E3`) e a IA só vê o apelido e o nome; o id fica no servidor.
 *
 * Tudo sai do banco filtrado pela organização da SESSÃO. Nada de custo, plano,
 * modelo, prompt, chave ou outra empresa entra aqui: o que não é lido não vaza.
 */
import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { lerEnquetes, type EnqueteCadastrada } from "@/lib/channels/atendimento-externo/enquete";
import { FUSO_PADRAO, lerConfig, numeroPostaNaAgenda, type ConfigDaAgenda } from "@/lib/channels/agenda-dos-grupos/regras";
import { camposDoFunil, escopoDoCampo } from "@/lib/leads/campos-do-funil";
import type { OpcaoPesquisavel } from "@/lib/leads/campos-pesquisaveis";
import { resolveUserNames } from "@/lib/mcp/tools/_users";
import { fusoValido } from "@/lib/tempo/fusos";

import { descreverCampo } from "./valor-do-campo";

export interface EtapaDoContexto {
  id: string;
  nome: string;
  pipeline_id: string;
  funil: string;
  /** Entrar nesta etapa fecha o negócio. */
  fecha: "ganho" | "perda" | null;
}
export interface CampoDoContexto {
  chave: string;
  nome: string;
  pipeline_id: string;
  tipo: string;
  opcoes: OpcaoPesquisavel[];
  aceita_novo: boolean;
}
export interface RegraDoContexto {
  id: string;
  nome: string;
  ligada: boolean;
  regra: {
    trigger_event: string;
    trigger_config: Record<string, unknown> | null;
    conditions: Array<{ field: string; op: string; value: string }>;
    actions: Array<{ type: string; config?: Record<string, unknown> }>;
  };
  retrato: string;
}
export interface GrupoDoContexto { chat_id: string; nome: string; channel_session_id: string }
export interface CardDoContexto {
  id: string;
  titulo: string;
  pipeline_id: string;
  stage_id: string;
  tags: string[];
  owner_user_id: string | null;
  custom_fields: Record<string, unknown>;
  /** Os 4 últimos números do telefone: distinguem dois cards com o mesmo nome. */
  final_do_telefone: string | null;
}

export interface ContextoDoEscritorio {
  fuso: string;
  nome: string;
  funis: Map<string, { id: string; nome: string }>;
  etapas: Map<string, EtapaDoContexto>;
  campos: Map<string, CampoDoContexto>;
  pessoas: Map<string, { id: string; nome: string }>;
  numeros: Map<string, { id: string; nome: string }>;
  grupos: Map<string, GrupoDoContexto>;
  automacoes: Map<string, RegraDoContexto>;
  /** Preenchido pela busca de card, durante a conversa. */
  cards: Map<string, CardDoContexto>;
  enquetes: EnqueteCadastrada[];
  agenda_dos_grupos: ConfigDaAgenda;
}

const MAX = 60;

/** O nome da conexão, ou o final do número: a pessoa precisa saber por onde a mensagem sai. */
function nomeDoNumero(s: { display_name: string | null; phone_number: string | null }): string {
  const nome = s.display_name?.trim();
  if (nome) return nome;
  return s.phone_number ? `WhatsApp final ${s.phone_number.slice(-4)}` : "WhatsApp";
}

export const COLUNAS_DA_REGRA = "id, name, is_active, trigger_event, trigger_config, conditions, actions";
/**
 * A impressão do que a regra FAZ. Se ela mudar entre a prévia e o "Confirmar", a
 * pessoa confirmaria outra coisa. Hash, e não a regra: uma ação pode levar segredo.
 */
export function retratoDaRegra(l: Record<string, unknown>): string {
  const corpo = JSON.stringify([l.trigger_event, l.trigger_config ?? null, l.conditions ?? [], l.actions ?? []]);
  return createHash("sha256").update(corpo).digest("hex");
}

export async function lerContexto(admin: SupabaseClient, orgId: string): Promise<ContextoDoEscritorio> {
  const [org, funis, etapas, membros, sessoes, grupos, regras, agenda, enquetes] = await Promise.all([
    admin.from("organizations").select("display_name, timezone").eq("id", orgId).maybeSingle(),
    admin.from("crm_pipelines").select("id, name, settings").eq("organization_id", orgId).eq("is_archived", false).order("position"),
    admin.from("crm_stages").select("id, name, pipeline_id, is_won, is_lost").eq("organization_id", orgId).eq("is_archived", false).order("position"),
    admin.from("user_organizations").select("user_id").eq("organization_id", orgId).is("revoked_at", null).limit(MAX),
    admin.from("channel_sessions").select("id, display_name, phone_number, provider").eq("organization_id", orgId).is("archived_at", null).limit(20),
    admin.from("channel_session_groups").select("group_chat_id, subject, channel_session_id").eq("organization_id", orgId).eq("enabled", true).order("subject").limit(MAX),
    admin.from("automation_rules").select(COLUNAS_DA_REGRA).eq("organization_id", orgId).order("created_at", { ascending: false }).limit(MAX),
    admin.from("agenda_grupos_config").select("*").eq("organization_id", orgId).maybeSingle(),
    lerEnquetes(admin, orgId),
  ]);
  const erro = [org, funis, etapas, membros, sessoes, grupos, regras, agenda].find((r) => r.error)?.error;
  if (erro) throw new Error(`assistente: contexto ilegível (${erro.code ?? "sem_codigo"})`);

  const listaDeFunis = (funis.data ?? []) as Array<{ id: string; name: string; settings: Record<string, unknown> | null }>;
  const nomeDoFunil = new Map(listaDeFunis.map((f) => [f.id, f.name]));
  const ids = ((membros.data ?? []) as Array<{ user_id: string }>).map((m) => m.user_id);
  const nomes = await resolveUserNames(admin, ids);
  const comApelido = <V>(letra: string, itens: V[]) => new Map(itens.map((v, i) => [`${letra}${i + 1}`, v]));
  const linhasDeSessao = (sessoes.data ?? []) as Array<{ id: string; display_name: string | null; phone_number: string | null; provider: string }>;
  const postam = new Set(linhasDeSessao.filter((s) => numeroPostaNaAgenda(s.provider)).map((s) => s.id));
  const fuso = (org.data as { timezone: string | null } | null)?.timezone ?? "";

  return {
    fuso: fuso && fusoValido(fuso) ? fuso : FUSO_PADRAO,
    nome: (org.data as { display_name: string | null } | null)?.display_name ?? "",
    funis: comApelido("F", listaDeFunis.map((f) => ({ id: f.id, nome: f.name }))),
    etapas: comApelido(
      "E",
      ((etapas.data ?? []) as Array<{ id: string; name: string; pipeline_id: string; is_won: boolean; is_lost: boolean }>)
        .filter((e) => nomeDoFunil.has(e.pipeline_id))
        .map((e) => ({
          id: e.id,
          nome: e.name,
          pipeline_id: e.pipeline_id,
          funil: nomeDoFunil.get(e.pipeline_id)!,
          fecha: e.is_won ? ("ganho" as const) : e.is_lost ? ("perda" as const) : null,
        })),
    ),
    campos: comApelido(
      "K",
      listaDeFunis.flatMap((f) =>
        camposDoFunil(f.settings)
          .filter((c) => escopoDoCampo(c) === "negocio")
          .map((c) => ({
            chave: c.key,
            nome: c.label,
            pipeline_id: f.id,
            tipo: c.type,
            opcoes: (Array.isArray(c.options) ? c.options : []).map((o) => (typeof o === "string" ? { value: o, label: o } : o)),
            aceita_novo: c.allow_new === true,
          })),
      ),
    ),
    pessoas: comApelido("P", ids.map((id) => ({ id, nome: nomes.get(id) ?? "Pessoa sem nome" }))),
    numeros: comApelido("N", linhasDeSessao.map((s) => ({ id: s.id, nome: nomeDoNumero(s) }))),
    grupos: comApelido(
      "G",
      ((grupos.data ?? []) as Array<{ group_chat_id: string; subject: string | null; channel_session_id: string }>)
        .filter((g) => postam.has(g.channel_session_id))
        .map((g) => ({ chat_id: g.group_chat_id, nome: g.subject ?? "Grupo sem nome", channel_session_id: g.channel_session_id })),
    ),
    automacoes: comApelido(
      "A",
      ((regras.data ?? []) as unknown as Array<RegraDoContexto["regra"] & { id: string; name: string; is_active: boolean }>).map((r) => ({
        id: r.id,
        nome: r.name,
        ligada: r.is_active,
        regra: { trigger_event: r.trigger_event, trigger_config: r.trigger_config, conditions: r.conditions ?? [], actions: r.actions ?? [] },
        retrato: retratoDaRegra(r as unknown as Record<string, unknown>),
      })),
    ),
    cards: new Map(),
    enquetes,
    agenda_dos_grupos: lerConfig(agenda.data),
  };
}

/** O contexto em texto para a IA. `muda` falso = atendente: só tira dúvida, então nada disto entra. */
export function contextoEmTexto(c: ContextoDoEscritorio): string {
  const linha = <V>(m: Map<string, V>, f: (v: V) => string) => [...m].map(([a, v]) => `${a} ${f(v)}`).join("\n") || "(nenhum)";
  const a = c.agenda_dos_grupos;
  return [
    `Escritório: ${c.nome}`,
    `Funis:\n${linha(c.funis, (f) => f.nome)}`,
    `Etapas dos funis:\n${linha(c.etapas, (e) => `${e.funil} › ${e.nome}${e.fecha ? ` (fecha como ${e.fecha})` : ""}`)}`,
    `Campos do card:\n${linha(c.campos, descreverCampo)}`,
    `Equipe:\n${linha(c.pessoas, (p) => p.nome)}`,
    `Números de WhatsApp:\n${linha(c.numeros, (n) => n.nome)}`,
    `Grupos ligados:\n${linha(c.grupos, (g) => g.nome)}`,
    a.ligada
      ? `Postagem em grupo: das ${a.janela_inicio}h às ${a.janela_fim}h, dias ${a.dias.join(",")} (0 = domingo), até ${a.ritmo_maximo} por ${a.ritmo_unidade} em cada grupo.`
      : "Postagem em grupo: DESLIGADA neste escritório. Se pedirem, use chamar_o_time para ligar.",
    `Automações que já existem:\n${linha(c.automacoes, (r) => `${r.nome} (${r.ligada ? "ligada" : "desligada"})`)}`,
  ].join("\n\n");
}
