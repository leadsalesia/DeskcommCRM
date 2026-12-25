import "server-only";

/**
 * PC-107 — as leituras do assistente interno: a chave, a fatia de tokens, a
 * conversa guardada e o que a IA consulta. Sempre com a organização e a pessoa
 * da SESSÃO. Card, agenda, tarefa e conversa saem pelo cliente da sessão (RLS):
 * o assistente não enxerga o que a pessoa não enxerga.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { ModelMessage } from "@/lib/agent-engine/edge/llm/run-model-call";
import { diaLocalISO } from "@/lib/agenda/fuso";
import { rotuloParaAEquipe } from "@/lib/contacts/rotulo-do-contato";

import type { AcaoPronta } from "./acoes";
import { configDoAssistente, TOKENS_POR_PEDIDO, TOKENS_SEM_FRANQUIA } from "./config";
import type { CardDoContexto, ContextoDoEscritorio } from "./contexto";
import type { Desenho } from "./desenho";
import { instanteDoTexto, quandoLegivel } from "./resolver";

export interface PedidoGuardado {
  id: string;
  tipo: string;
  status: string;
  desenho: Desenho;
  erro: string | null;
  resposta: string | null;
  created_at: string;
  confirmado_em: string | null;
}
export type ConteudoDaMensagem =
  | { tipo: "pessoa"; texto: string }
  | { tipo: "resposta"; texto: string; link: string | null }
  | { tipo: "pergunta"; texto: string; opcoes: string[] }
  | { tipo: "pedido"; sugestao: { texto: string; pedido: string } | null };
export interface MensagemGuardada {
  id: string;
  papel: "pessoa" | "assistente";
  conteudo: ConteudoDaMensagem;
  pedido_id: string | null;
  created_at: string;
}

export const COLUNAS_DO_PEDIDO = "id, tipo, status, desenho, erro, resposta, created_at, confirmado_em";

export async function assistenteLigado(admin: SupabaseClient, orgId: string): Promise<boolean> {
  const { data } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
  return configDoAssistente((data as { settings?: unknown } | null)?.settings).ligado;
}

/** Em pedidos, e não em tokens: é a unidade que a pessoa entende. */
export async function usoDoCiclo(admin: SupabaseClient, orgId: string): Promise<{ pedidos_do_mes: number; pedidos_usados: number; acabou: boolean }> {
  const { data, error } = await admin.rpc("fn_fatia_do_assistente", { p_org: orgId });
  if (error) throw new Error(`assistente: fatia ilegível (${error.code ?? "sem_codigo"})`);
  const linha = (Array.isArray(data) ? data[0] : data) as { limite: number | string | null; usados: number | string } | undefined;
  const limite = linha?.limite === null || linha?.limite === undefined ? TOKENS_SEM_FRANQUIA : Number(linha.limite);
  const usados = Number(linha?.usados ?? 0);
  const pedidos = Math.floor(limite / TOKENS_POR_PEDIDO);
  const acabou = usados >= limite;
  return { pedidos_do_mes: pedidos, pedidos_usados: acabou ? pedidos : Math.min(pedidos, Math.ceil(usados / TOKENS_POR_PEDIDO)), acabou };
}

export async function lerConversa(
  admin: SupabaseClient,
  orgId: string,
  userId: string,
  quantas = 40,
): Promise<{ mensagens: MensagemGuardada[]; pedidos: PedidoGuardado[] }> {
  const [m, p] = await Promise.all([
    admin
      .from("assistente_mensagens")
      .select("id, papel, conteudo, pedido_id, created_at")
      .eq("organization_id", orgId)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(quantas),
    admin
      .from("assistente_pedidos")
      .select(COLUNAS_DO_PEDIDO)
      .eq("organization_id", orgId)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(60),
  ]);
  if (m.error || p.error) throw new Error(`assistente: conversa ilegível (${(m.error ?? p.error)?.code ?? "sem_codigo"})`);
  return {
    mensagens: ((m.data ?? []) as unknown as MensagemGuardada[]).reverse(),
    pedidos: (p.data ?? []) as unknown as PedidoGuardado[],
  };
}

const SITUACAO: Record<string, string> = {
  proposto: "a pessoa ainda não confirmou",
  executando: "sendo feito",
  feito: "confirmado e feito",
  falhou: "não deu certo",
  desfazendo: "sendo desfeito",
  desfeito: "desfeito pela pessoa",
  trocado: "trocado por outro pedido",
  enviado: "enviado ao time",
  respondido: "o time respondeu",
};

/** As últimas trocas (12 h) no formato do modelo, sempre começando pela pessoa. */
export function historicoParaOModelo(c: { mensagens: MensagemGuardada[]; pedidos: PedidoGuardado[] }, agora: Date): ModelMessage[] {
  const pedidos = new Map(c.pedidos.map((p) => [p.id, p]));
  const recentes = c.mensagens.filter((m) => agora.getTime() - new Date(m.created_at).getTime() < 12 * 3_600_000).slice(-10);
  while (recentes[0] && recentes[0].papel !== "pessoa") recentes.shift();
  return recentes.map((m): ModelMessage => {
    if (m.conteudo.tipo === "pessoa") return { role: "user", content: m.conteudo.texto };
    if (m.conteudo.tipo === "pedido") {
      const p = m.pedido_id ? pedidos.get(m.pedido_id) : undefined;
      const resumo = p
        ? `${p.desenho.titulo}: ${p.desenho.linhas.map((l) => `${l.rotulo} ${l.texto}`).join("; ")}${p.desenho.mensagens.length ? `; texto: ${p.desenho.mensagens.join(" / ")}` : ""}. Situação: ${SITUACAO[p.status] ?? p.status}.`
        : "prévia que já venceu.";
      return { role: "assistant", content: `[Mostrei uma prévia] ${resumo}` };
    }
    const opcoes = m.conteudo.tipo === "pergunta" && m.conteudo.opcoes.length ? ` (opções: ${m.conteudo.opcoes.join(" | ")})` : "";
    return { role: "assistant", content: m.conteudo.texto + opcoes };
  });
}

/** Cards por nome do card ou do contato, pelo que a pessoa enxerga. */
export async function buscarCards(sessao: SupabaseClient, orgId: string, nome: string): Promise<CardDoContexto[]> {
  // `%`, `_` e a sintaxe do PostgREST não podem vir do texto da IA.
  const limpo = nome.replace(/[%_,()\\"*:.]/g, " ").replace(/\s+/g, " ").trim();
  if (limpo.length < 2) return [];
  const colunas = "id, title, pipeline_id, stage_id, tags, owner_user_id, custom_fields";
  const base = () => sessao.from("crm_leads").select(colunas).eq("organization_id", orgId).order("updated_at", { ascending: false }).limit(5);
  const [porTitulo, contatos] = await Promise.all([
    base().ilike("title", `%${limpo}%`),
    sessao.from("contacts").select("id").eq("organization_id", orgId).or(`name.ilike.%${limpo}%,display_name.ilike.%${limpo}%`).limit(10),
  ]);
  const ids = ((contatos.data ?? []) as Array<{ id: string }>).map((c) => c.id);
  const porContato = ids.length ? await base().in("contact_id", ids) : { data: [] };
  const vistos = new Map<string, CardDoContexto>();
  for (const l of [...(porTitulo.data ?? []), ...(porContato.data ?? [])] as Array<Record<string, unknown>>) {
    vistos.set(String(l.id), {
      id: String(l.id),
      titulo: String(l.title ?? ""),
      pipeline_id: String(l.pipeline_id),
      stage_id: String(l.stage_id),
      tags: (l.tags as string[] | null) ?? [],
      owner_user_id: (l.owner_user_id as string | null) ?? null,
      custom_fields: (l.custom_fields as Record<string, unknown> | null) ?? {},
    });
  }
  return [...vistos.values()].slice(0, 5);
}

const ESPERA_RECENTE_H = 48;

/** O que a primeira tela mostra sem gastar IA: quem espera resposta e se há postagem em grupo. */
export async function lerInicio(sessao: SupabaseClient, admin: SupabaseClient, orgId: string): Promise<{ esperando: number | null; posta_em_grupo: boolean }> {
  const [espera, agenda] = await Promise.all([
    sessao
      .from("conversations")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", orgId)
      .eq("is_group", false)
      .gte("awaiting_since", new Date(Date.now() - ESPERA_RECENTE_H * 3_600_000).toISOString())
      .not("status", "in", "(closed,archived,resolved)"),
    admin.from("agenda_grupos_config").select("ligada").eq("organization_id", orgId).maybeSingle(),
  ]);
  return {
    esperando: espera.error ? null : (espera.count ?? 0),
    posta_em_grupo: (agenda.data as { ligada?: boolean } | null)?.ligada === true,
  };
}

/** O dia da pessoa. "Espera resposta" conta só as últimas 48 h: a fila antiga assusta e não ajuda. */
export async function lerMeuDia(sessao: SupabaseClient, c: ContextoDoEscritorio, orgId: string, userId: string, agora: Date) {
  const hoje = diaLocalISO(agora, c.fuso);
  const inicio = instanteDoTexto(`${hoje} 00:00`, c.fuso).toISOString();
  const fim = new Date(instanteDoTexto(`${hoje} 23:59`, c.fuso).getTime() + 60_000).toISOString();
  const recente = new Date(agora.getTime() - ESPERA_RECENTE_H * 3_600_000).toISOString();
  const [agenda, tarefas, esperando] = await Promise.all([
    sessao
      .from("calendar_appointments")
      .select("title, starts_at, status, owner_user_id")
      .eq("organization_id", orgId)
      .gte("starts_at", inicio)
      .lt("starts_at", fim)
      .neq("status", "cancelled")
      .order("starts_at")
      .limit(20),
    sessao
      .from("crm_tasks")
      .select("title, due_date")
      .eq("organization_id", orgId)
      .eq("assigned_to", userId)
      .in("status", ["pending", "in_progress"])
      .lt("due_date", fim)
      .order("due_date")
      .limit(15),
    sessao
      .from("conversations")
      .select("awaiting_since, contacts(name, display_name, phone_number)", { count: "exact" })
      .eq("organization_id", orgId)
      .eq("is_group", false)
      .gte("awaiting_since", recente)
      .not("status", "in", "(closed,archived,resolved)")
      .order("awaiting_since")
      .limit(5),
  ]);
  const pessoa = (id: string | null) => [...c.pessoas.values()].find((p) => p.id === id)?.nome ?? null;
  return {
    agenda_de_hoje: ((agenda.data ?? []) as Array<{ title: string; starts_at: string; status: string; owner_user_id: string | null }>).map((a) => ({
      o_que: a.title,
      quando: quandoLegivel(new Date(a.starts_at), c.fuso),
      com_quem_da_equipe: pessoa(a.owner_user_id),
      minha: a.owner_user_id === userId,
    })),
    minhas_tarefas_de_hoje_ou_vencidas: ((tarefas.data ?? []) as Array<{ title: string; due_date: string }>).map((x) => ({
      o_que: x.title,
      prazo: quandoLegivel(new Date(x.due_date), c.fuso),
      vencida: new Date(x.due_date) < agora,
    })),
    esperando_resposta_nas_ultimas_48h: {
      quantos: esperando.count ?? 0,
      os_que_esperam_ha_mais_tempo: ((esperando.data ?? []) as unknown as Array<{ awaiting_since: string; contacts: Parameters<typeof rotuloParaAEquipe>[0] | null }>).map(
        (x) => ({ nome: x.contacts ? rotuloParaAEquipe(x.contacts) : null, desde: quandoLegivel(new Date(x.awaiting_since), c.fuso) }),
      ),
    },
  };
}

/**
 * Completa a prévia com o que só o banco sabe: quantas vezes o gatilho aconteceu
 * em 7 dias e quantos compromissos há no dia que vai fechar. Medição que falha
 * some da prévia; número estimado não aparece.
 */
export async function medir(admin: SupabaseClient, orgId: string, acao: AcaoPronta, c: ContextoDoEscritorio, agora: Date): Promise<{ acao: AcaoPronta; vezes: number | null }> {
  if (acao.tipo === "fechar_agenda") {
    const dia = acao.corpo.exception_date;
    const meiaNoite = instanteDoTexto(`${dia} 00:00`, c.fuso).getTime();
    const { count, error } = await admin
      .from("calendar_appointments")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", orgId)
      .eq("owner_user_id", acao.corpo.user_id)
      .neq("status", "cancelled")
      .gte("starts_at", new Date(meiaNoite + acao.corpo.start_minute * 60_000).toISOString())
      .lt("starts_at", new Date(meiaNoite + acao.corpo.end_minute * 60_000).toISOString());
    return { acao: { ...acao, marcados: error ? 0 : (count ?? 0) }, vezes: null };
  }
  // Os dois gatilhos de tempo não têm evento guardado: não há o que contar.
  if (acao.tipo !== "criar_automacao" || acao.corpo.trigger_event === "lead.stage_stale" || acao.corpo.trigger_event === "lead.silent_for") {
    return { acao, vezes: null };
  }
  const condicoes = (acao.corpo.conditions ?? []) as Array<{ field: string; op: string; value: string }>;
  // Só a comparação exata se repete na consulta; "contém" ignora acento e caixa.
  if (condicoes.some((x) => x.op !== "eq" || !x.field.startsWith("event."))) return { acao, vezes: null };
  let q = admin
    .from("event_log")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", orgId)
    .eq("event_type", acao.corpo.trigger_event)
    .gte("created_at", new Date(agora.getTime() - 7 * 86_400_000).toISOString());
  for (const x of condicoes) q = q.eq(`payload->>${x.field.slice(6)}`, x.value);
  const { count, error } = await q;
  return { acao, vezes: error ? null : (count ?? null) };
}
