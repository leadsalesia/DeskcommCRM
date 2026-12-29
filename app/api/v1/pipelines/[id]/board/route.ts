/**
 * GET /api/v1/pipelines/[id]/board
 *
 * Returns the full board snapshot for the Kanban: pipeline metadata + active
 * stages (ordered by position) + open leads (excluding archived). All RLS-
 * filtered to the caller's org via cookie session.
 *
 * Why this exists: previously useBoard hit supabase-js directly from the
 * browser. The auth cookie is httpOnly, which the browser Supabase client
 * cannot read — auth.uid() came back null and RLS dropped the pipeline row,
 * surfacing as PostgREST "Cannot coerce result to a single JSON object"
 * (PGRST116). Routing through the API ensures the server-side cookie reader
 * runs, same as every other authed query.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { loadAuthUser } from "@/lib/auth/server";
import { traduzir } from "@/lib/i18n/dicionario";
import {
  roteiaProximasAcoes,
  type EstadoDoContato,
  type PropostaAmbigua,
} from "@/lib/leads/next-action";
import type { LeadCandidate } from "@/lib/leads/active-lead";
import { anexarDadosDoContato, type LinhaDoContatoNoQuadro } from "@/lib/kanban/dados-do-contato";
import { lerPedido, TODOS_OS_CARDS, type RecortePedido } from "@/lib/kanban/funil-por-etapa";
import { anexarTarefasAosNegocios, type LinhaDaTarefaNoQuadro } from "@/lib/kanban/tarefas-no-quadro";
import { buscaEmLotes } from "@/lib/supabase/em-lotes";
import { calcularQualidade, sinaisDaLinha, type LinhaDaQualidade } from "@/lib/dados/qualidade";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { idsDeContatosPessoais } from "@/app/api/v1/conversations/_handler";
import type { BoardData, Pipeline, RecorteDoQuadro, Stage } from "@/lib/kanban/types";
import type { Lead } from "@/lib/types/leads";

export const dynamic = "force-dynamic";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/**
 * Anexa a identidade do agente dono (nome + versão publicada) aos leads que têm
 * `owner_kind='ai'`.
 *
 * **Sem filtro de `is_active`/`archived_at` de propósito.** Quem é o dono é
 * pergunta de EXIBIÇÃO e vale para qualquer agente: desativar um bot não pode
 * transformar os negócios dele em cards anônimos. A lista de agentes que PODEM
 * receber um lead (o picker, `/api/v1/ai/agents/assignable`) é outra pergunta e
 * lá os filtros estão certos.
 *
 * `organization_id` é filtrado explicitamente — vem do pipeline já validado pela
 * RLS do caller, nunca do body.
 */
async function withOwnerAgents(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leads: Lead[],
): Promise<{ leads: Lead[]; error: string | null }> {
  const agentIds = [
    ...new Set(
      leads
        .filter((l) => l.owner_kind === "ai" && l.owner_agent_id)
        .map((l) => l.owner_agent_id as string),
    ),
  ];
  if (agentIds.length === 0) return { leads, error: null };

  const { data: agents, error: agentsErr } = await supabase
    .from("ai_agents")
    .select("id, name, published_version_id")
    .eq("organization_id", organizationId)
    .in("id", agentIds);
  if (agentsErr) return { leads, error: agentsErr.message };

  const agentRows = (agents ?? []) as Array<{
    id: string;
    name: string;
    published_version_id: string | null;
  }>;

  const publishedIds = agentRows
    .map((a) => a.published_version_id)
    .filter((v): v is string => !!v);
  const versionById = new Map<string, number>();
  if (publishedIds.length > 0) {
    const { data: versions, error: versionsErr } = await supabase
      .from("ai_agent_versions")
      .select("id, version_number")
      .eq("organization_id", organizationId)
      .in("id", publishedIds);
    if (versionsErr) return { leads, error: versionsErr.message };
    for (const v of (versions ?? []) as Array<{ id: string; version_number: number }>) {
      versionById.set(v.id, v.version_number);
    }
  }

  const byId = new Map(agentRows.map((a) => [a.id, a]));
  return {
    leads: leads.map((lead) => {
      if (lead.owner_kind !== "ai" || !lead.owner_agent_id) return lead;
      const agent = byId.get(lead.owner_agent_id);
      if (!agent) return lead;
      return {
        ...lead,
        owner_agent: {
          id: agent.id,
          name: agent.name,
          version_number: agent.published_version_id
            ? (versionById.get(agent.published_version_id) ?? null)
            : null,
        },
      };
    }),
    error: null,
  };
}

/**
 * Anexa a próxima ação proposta pelo agente aos leads que a receberam.
 *
 * Os candidatos são buscados por CONTATO na org inteira, e não só neste
 * pipeline: `resolveActiveLeadForContact` precisa enxergar todos os negócios
 * abertos da pessoa para poder chamar de ambíguo o que é ambíguo. Recortando a
 * lista por pipeline, dois negócios ambíguos em boards diferentes apareceriam
 * como um único negócio em cada board, e os dois exibiriam a mesma proposta.
 */
/**
 * Abre um item de caixa por proposta sem dono — no máximo um por contato.
 *
 * Deduplicado por (kind, ref_id, status='open') porque o board é lido a cada
 * refresh: sem isto, um contato ambíguo produziria um item por render até a
 * caixa virar ruído e ninguém mais olhar.
 *
 * Falha aqui NÃO derruba o board: o aviso é importante, mas menos que a tela
 * abrir. O erro sobe para o Sentry pelo caminho normal de exceção não tratada
 * do handler — o que não pode é o usuário perder o board por causa do aviso.
 */
async function avisaAmbiguas(
  // Service role: na Central só o servidor grava, e quem abre o quadro pode ser
  // só leitura. Toda consulta aqui filtra a organização da sessão.
  supabase: ReturnType<typeof createAdminClient>,
  organizationId: string,
  ambiguas: PropostaAmbigua[],
): Promise<void> {
  if (ambiguas.length === 0) return;

  const { data: jaAbertos } = await buscaEmLotes(
    ambiguas.map((a) => a.contact_id),
    (lote) =>
      supabase
        .from("agent_inbox_items")
        .select("ref_id")
        .eq("organization_id", organizationId)
        .eq("kind", "next_action_ambiguous")
        .eq("status", "open")
        .in("ref_id", lote),
  );
  const abertos = new Set(
    ((jaAbertos ?? []) as Array<{ ref_id: string }>).map((r) => r.ref_id),
  );

  const novos = ambiguas
    .filter((a) => !abertos.has(a.contact_id))
    .map((a) => ({
      organization_id: organizationId,
      kind: "next_action_ambiguous",
      severity: "warn",
      title: `A IA propôs uma próxima ação, mas o contato tem ${a.candidateIds.length} negócios abertos`,
      body: `Proposta: "${a.texto}". Escolha a qual negócio ela pertence — o sistema não adivinha para não executar no negócio errado.`,
      ref_kind: "contact",
      ref_id: a.contact_id,
      status: "open",
    }));
  if (novos.length === 0) return;

  await supabase.from("agent_inbox_items").insert(novos);
}

/**
 * Anexa o score aos leads que o têm — LEFT JOIN, nunca INNER.
 *
 * Score ausente é estado legítimo (sinal insuficiente, cenário 17). Um INNER
 * apagaria do quadro justamente os leads sem sinal, que são os que mais
 * precisam de atenção humana — o oposto do que o produto existe para fazer.
 *
 * A faixa vem PERSISTIDA e é entregue como está: recalculá-la aqui (ou na UI)
 * ignoraria a histerese e devolveria o card piscando na fronteira, no único
 * lugar onde o CHECK de coerência não alcança.
 */
async function withScores(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leads: Lead[],
): Promise<{ leads: Lead[]; error: string | null }> {
  if (leads.length === 0) return { leads, error: null };

  const { data, error } = await buscaEmLotes(
    leads.map((l) => l.id),
    (lote) =>
      supabase
        .from("crm_lead_scores")
        .select(
          "lead_id, ai_probability, ai_probability_reason, ai_probability_band, ai_probability_evidence, ai_probability_at",
        )
        .eq("organization_id", organizationId)
        .in("lead_id", lote),
  );
  if (error) return { leads, error: error.message };

  const porLead = new Map<string, NonNullable<Lead["score"]>>();
  for (const row of (data ?? []) as Array<{
    lead_id: string;
    ai_probability: number | string | null;
    ai_probability_reason: string | null;
    ai_probability_band: string | null;
    ai_probability_evidence: { factors?: unknown } | null;
    ai_probability_at: string | null;
  }>) {
    // `numeric` chega como string no supabase-js; `null` continua null — e a
    // diferença entre null e 0 é justamente o que não pode se perder aqui.
    if (row.ai_probability === null || row.ai_probability_band === null) continue;
    const factors = Array.isArray(row.ai_probability_evidence?.factors)
      ? (row.ai_probability_evidence.factors as NonNullable<Lead["score"]>["factors"])
      : [];
    porLead.set(row.lead_id, {
      probability: Number(row.ai_probability),
      reason: row.ai_probability_reason ?? "",
      band: row.ai_probability_band as NonNullable<Lead["score"]>["band"],
      factors,
      at: row.ai_probability_at,
    });
  }

  return {
    leads: leads.map((lead) => {
      const score = porLead.get(lead.id);
      return score ? { ...lead, score } : lead;
    }),
    error: null,
  };
}

/**
 * Anexa a conversa mais recente do contato — o atalho do quadro para o inbox.
 *
 * LEFT, como o score: lead sem contato (criado à mão, vindo de webhook) e
 * contato sem conversa são estados normais, e sumir com esses cards do quadro
 * seria esconder justamente os que ninguém atendeu ainda.
 *
 * A MAIS RECENTE por contato, não todas: o card mostra uma linha, e escolher na
 * UI exigiria trazer o histórico inteiro de cada lead para descartar quase tudo.
 *
 * Ordena por `last_message_at` e fica com a primeira de cada contato — as
 * conversas já vêm ordenadas, então o primeiro visto é o mais recente.
 *
 * A MESMA consulta traz os marcadores de TODAS as conversas do contato
 * (`conversation_tags`, a terceira caixa — decisão do dono, doc 40, 19/09).
 * Aqui e não numa função própria porque ela já lê cada conversa do contato:
 * uma coluna a mais custa bytes; outra consulta com a mesma lista de ids na URL
 * custaria outra ida ao banco por quadro aberto.
 */
async function withConversas(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leads: Lead[],
): Promise<{ leads: Lead[]; error: string | null }> {
  const contactIds = [...new Set(leads.map((l) => l.contact_id).filter((c): c is string => !!c))];
  if (contactIds.length === 0) return { leads, error: null };

  // Em lotes, e a ordem continua valendo para o que importa: as conversas de um
  // contato caem todas no mesmo lote, e é DENTRO do contato que "a primeira vista
  // vence" lê a ordem.
  const { data, error } = await buscaEmLotes(contactIds, (lote) =>
    supabase
      .from("conversations")
      .select("id, contact_id, last_message_preview, last_message_at, unread_count_for_assignee, tags")
      .eq("organization_id", organizationId)
      .in("contact_id", lote)
      .order("last_message_at", { ascending: false, nullsFirst: false }),
  );
  if (error) return { leads, error: error.message };

  const porContato = new Map<string, NonNullable<Lead["conversa"]>>();
  const marcadoresPorContato = new Map<string, Set<string>>();
  for (const row of (data ?? []) as Array<{
    id: string;
    contact_id: string;
    last_message_preview: string | null;
    last_message_at: string | null;
    unread_count_for_assignee: number | null;
    tags: string[] | null;
  }>) {
    // Os marcadores somam TODAS as conversas; a linha do card é só a mais recente.
    for (const tag of row.tags ?? []) {
      const doContato = marcadoresPorContato.get(row.contact_id) ?? new Set<string>();
      doContato.add(tag);
      marcadoresPorContato.set(row.contact_id, doContato);
    }
    // Primeira vista vence: a consulta já veio ordenada por atividade.
    if (porContato.has(row.contact_id)) continue;
    porContato.set(row.contact_id, {
      id: row.id,
      preview: row.last_message_preview,
      last_message_at: row.last_message_at,
      unread: row.unread_count_for_assignee ?? 0,
    });
  }

  return {
    leads: leads.map((lead) => {
      if (!lead.contact_id) return lead;
      const conversa = porContato.get(lead.contact_id);
      const marcadores = marcadoresPorContato.get(lead.contact_id);
      return {
        ...lead,
        // `null`, nunca ausente: contato sem conversa é "não há conversa", e é
        // assim que o card e o dossiê sabem mostrar "Abrir conversa" (#1993).
        // Ausente (`undefined`) fica para o lead SEM contato, que sai acima.
        conversa: conversa ?? null,
        // Vazio não vira campo, como `contact_tags`: o payload não engorda.
        ...(marcadores && marcadores.size > 0 ? { conversation_tags: [...marcadores] } : {}),
      };
    }),
    error: null,
  };
}

/**
 * Anexa os marcadores do CONTATO — a outra caixa de marcador do produto.
 *
 * O filtro de marcador do quadro lia só `crm_leads.tags`, escrita em "Editar
 * lead". Quem marca a PESSOA (no Inbox ou na ficha) escreve em `contacts.tags`,
 * e esse marcador não chegava ao quadro: não filtrava e nem aparecia na lista
 * de opções. É o mesmo desencontro que o Inbox tinha no filtro dele.
 *
 * LEFT, como o score e a conversa: negócio sem contato é estado normal, e o
 * card dele não pode sumir do quadro por não ter marcador de pessoa.
 *
 * Marcador vazio não vira campo: `contact_tags` só é escrito quando há alguma
 * etiqueta, para o payload do quadro não engordar com array vazio em todo card.
 *
 * A MESMA leitura de `contacts` também alimenta telefone, e-mail e links do card
 * (`anexarDadosDoContato`): uma consulta por quadro, não duas.
 */
async function withMarcadoresDoContato(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leadsDoQuadro: Lead[],
): Promise<{ leads: Lead[]; error: string | null }> {
  const contactIds = [
    ...new Set(leadsDoQuadro.map((l) => l.contact_id).filter((c): c is string => !!c)),
  ];
  if (contactIds.length === 0) return { leads: leadsDoQuadro, error: null };

  const { data, error } = await buscaEmLotes(contactIds, (lote) =>
    supabase
      .from("contacts")
      .select("id, tags, phone_number, email, custom_fields, is_anonymized")
      .eq("organization_id", organizationId)
      .in("id", lote),
  );
  if (error) return { leads: leadsDoQuadro, error: error.message };

  const linhas = (data ?? []) as Array<{ id: string; tags: string[] | null } & LinhaDoContatoNoQuadro>;
  const leads = anexarDadosDoContato(leadsDoQuadro, linhas);

  const porContato = new Map<string, string[]>();
  for (const row of linhas) {
    const tags = row.tags ?? [];
    if (tags.length > 0) porContato.set(row.id, tags);
  }
  if (porContato.size === 0) return { leads, error: null };

  return {
    leads: leads.map((lead) => {
      const contact_tags = lead.contact_id ? porContato.get(lead.contact_id) : undefined;
      return contact_tags ? { ...lead, contact_tags } : lead;
    }),
    error: null,
  };
}

async function withNextActions(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leads: Lead[],
  defaultPipelineId: string | null,
): Promise<{ leads: Lead[]; error: string | null }> {
  const contactIds = [
    ...new Set(leads.map((l) => l.contact_id).filter((c): c is string => !!c)),
  ];
  if (contactIds.length === 0) return { leads, error: null };

  const [{ data: estados, error: estadosErr }, { data: candidatos, error: candErr }] =
    await Promise.all([
      buscaEmLotes(contactIds, (lote) =>
        supabase
          .from("lead_state")
          .select("contact_id, next_action, next_action_seq, updated_at")
          .eq("organization_id", organizationId)
          .in("contact_id", lote)
          .not("next_action", "is", null),
      ),
      buscaEmLotes(contactIds, (lote) =>
        supabase
          .from("crm_leads")
          .select(
            "id, organization_id, pipeline_id, status, last_activity_at, created_at, contact_id",
          )
          .eq("organization_id", organizationId)
          .eq("status", "open")
          .in("contact_id", lote),
      ),
    ]);
  if (estadosErr) return { leads, error: estadosErr.message };
  if (candErr) return { leads, error: candErr.message };
  if (!estados || estados.length === 0) return { leads, error: null };

  const { porLead, ambiguas } = roteiaProximasAcoes(
    estados as EstadoDoContato[],
    (candidatos ?? []) as Array<LeadCandidate & { contact_id: string | null }>,
    { defaultPipelineId },
  );

  // Recusar o palpite não pode virar silêncio: a proposta que não achou dono vai
  // para a caixa, onde um humano desambigua. Escrever a partir de um GET não é
  // bonito, e é deliberado — a ambiguidade só EXISTE quando se olha o conjunto
  // de negócios abertos AGORA, e é aqui que esse olhar acontece. Fazer no
  // momento da escrita da proposta perderia o caso em que o segundo negócio
  // nasce depois dela.
  await avisaAmbiguas(createAdminClient(), organizationId, ambiguas);

  if (porLead.size === 0) return { leads, error: null };

  return {
    leads: leads.map((lead) => {
      const acao = porLead.get(lead.id);
      return acao ? { ...lead, next_action: acao } : lead;
    }),
    error: null,
  };
}

/**
 * Anexa o resumo das tarefas EM ABERTO de cada negócio — o selo do card e,
 * desde 03/11/2026, as próximas pelo nome (título e prazo, até duas).
 *
 * Uma leitura de `crm_tasks` para o quadro inteiro, em lotes de ids como as
 * outras: o card não pode custar uma consulta por negócio. Só as abertas vêm do
 * banco, porque é só o que o selo conta; a régua de "aberta" e "atrasada" é a
 * mesma da lista do dossiê (`lib/kanban/tarefas-no-quadro.ts`).
 *
 * Erro de leitura derruba o quadro com 500, como as outras etapas desta rota:
 * um quadro que some com o selo em silêncio diria "nenhuma tarefa pendente"
 * justamente no dia em que não sabe.
 */
async function withTarefas(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  leads: Lead[],
): Promise<{ leads: Lead[]; error: string | null }> {
  const leadIds = leads.map((l) => l.id);
  if (leadIds.length === 0) return { leads, error: null };

  const { data, error } = await buscaEmLotes(leadIds, (lote) =>
    supabase
      .from("crm_tasks")
      .select("id, lead_id, title, due_date, status")
      .eq("organization_id", organizationId)
      .in("lead_id", lote)
      .in("status", ["pending", "in_progress"]),
  );
  if (error) return { leads, error: error.message };

  return {
    leads: anexarTarefasAosNegocios(leads, (data ?? []) as LinhaDaTarefaNoQuadro[]),
    error: null,
  };
}

/**
 * Anexa a NOTA DE QUALIDADE (0–100), o nível A–D e o "por que" — v3, seção 2.
 *
 * Os fatos vêm de `fn_dados_qualidade_do_lead` (migration 9019, SECURITY
 * INVOKER: vale a RLS de quem abre o quadro — o atendente em "só os seus" não
 * recebe fato de lead de ninguém), e a nota sai de `calcularQualidade`, a MESMA
 * regra do painel de Dados. É isso que faz `?nivel=A` no quadro mostrar os
 * mesmos leads que o painel conta como A.
 *
 * Falha aqui NÃO derruba o quadro: a nota é leitura de apoio, e um quadro que
 * não abre por causa dela é pior que um quadro sem selo. O erro vai para o log
 * estruturado, e os cards saem sem a nota (o selo some, o filtro de nível não
 * acha ninguém) — nunca com uma nota inventada.
 */
async function withQualidade(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  pipelineId: string,
  leads: Lead[],
  agora: Date,
): Promise<{ leads: Lead[]; interesses: string[] }> {
  if (leads.length === 0) return { leads, interesses: [] };
  let resposta: { data: unknown; error: { code?: string; message: string } | null };
  try {
    resposta = await supabase.rpc("fn_dados_qualidade_do_lead", {
      p_org: organizationId,
      p_pipeline_id: pipelineId,
    });
  } catch (e) {
    resposta = { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
  }
  const { data, error } = resposta;
  if (error) {
    logger.warn("quadro sem a nota de qualidade", { pipelineId, code: error.code, message: error.message });
    return { leads, interesses: [] };
  }
  const porLead = new Map<string, LinhaDaQualidade & { no_universo?: boolean | null }>();
  // Os interesses do funil INTEIRO, e não só dos cards que vieram: é a lista do
  // filtro "Interesse", que no recorte por etapa (PC-096) não pode encolher.
  const interesses = new Set<string>();
  for (const linha of (data ?? []) as Array<LinhaDaQualidade & { no_universo?: boolean | null }>) {
    porLead.set(linha.lead_id, linha);
    const interesse = linha.interesse?.trim();
    if (interesse && linha.status !== "archived") interesses.add(interesse);
  }
  const comNota = leads.map((lead) => {
    const linha = porLead.get(lead.id);
    return linha
      ? {
          ...lead,
          qualidade: calcularQualidade(sinaisDaLinha(linha), agora),
          noRecorteDoPainel: linha.no_universo === true,
        }
      : lead;
  });
  return { leads: comNota, interesses: [...interesses].sort() };
}

/**
 * PC-096: os cards mais recentes de cada etapa e os totais da etapa INTEIRA, numa
 * ida ao banco (`fn_funil_abertura`, migration 9062). Pedido do funil inteiro usa
 * a mesma função com o limite aberto — é o que mantém a ordem igual nos dois
 * modos, e não corta em 1.000 cards como a leitura direta da tabela.
 *
 * `null` = a função não reconheceu quem chama como membro (acesso de plataforma
 * sem vínculo, por exemplo): o quadro cai na leitura de sempre, que a RLS decide.
 */
interface Abertura extends Omit<RecorteDoQuadro, "completo" | "interesses"> {
  cards: Lead[];
}

async function lerAbertura(
  supabase: Awaited<ReturnType<typeof createClient>>,
  pipelineId: string,
  pedido: RecortePedido,
): Promise<{ abertura: Abertura | null; error: string | null }> {
  const { data, error } = await supabase.rpc("fn_funil_abertura", {
    p_pipeline: pipelineId,
    p_por_etapa: pedido.inteiro ? TODOS_OS_CARDS : pedido.porEtapa,
    p_mais: pedido.inteiro ? {} : pedido.mais,
    p_incluir: pedido.incluir,
  });
  if (error) return { abertura: null, error: error.message };
  return { abertura: (data as unknown as Abertura | null) ?? null, error: null };
}

/** O quadro de sempre: todos os cards do funil, na ordem de `position_in_stage`. */
function lerTodosOsCards(supabase: Awaited<ReturnType<typeof createClient>>, pipelineId: string) {
  return supabase
    .from("crm_leads")
    .select("*")
    .eq("pipeline_id", pipelineId)
    .neq("status", "archived")
    .order("position_in_stage");
}

export async function GET(req: NextRequest, ctx: RouteCtx): Promise<Response> {
  const requestId = randomUUID();
  const { id: pipelineId } = await ctx.params;

  const supabase = await createClient();
  const {
    data: { user },
    error: authErr,
  } = await supabase.auth.getUser();
  if (authErr || !user) {
    return fail("unauthenticated", "Auth required.", 401, { requestId });
  }
  const authUser = await loadAuthUser();
  const t = (texto: string) => traduzir(texto, authUser?.idioma ?? "pt-BR");

  // `null` = a chave "poucos cards por etapa" está desligada (quem decide é a
  // página, que lê a organização): o quadro é o de sempre.
  const pedido = lerPedido(req.nextUrl.searchParams);

  const [
    { data: pipeline, error: pipelineErr },
    { data: stages, error: stagesErr },
    { abertura, error: aberturaErr },
    leadsDaPrimeiraIda,
  ] = await Promise.all([
    supabase.from("crm_pipelines").select("*").eq("id", pipelineId).maybeSingle(),
    supabase
      .from("crm_stages")
      .select("*")
      .eq("pipeline_id", pipelineId)
      .eq("is_archived", false)
      .order("position"),
    pedido
      ? lerAbertura(supabase, pipelineId, pedido)
      : Promise.resolve({ abertura: null, error: null }),
    pedido ? null : lerTodosOsCards(supabase, pipelineId),
  ]);
  if (aberturaErr) return fail("internal_error", aberturaErr, 500, { requestId });
  const { data: leads, error: leadsErr } = abertura
    ? { data: abertura.cards, error: null }
    : (leadsDaPrimeiraIda ?? (await lerTodosOsCards(supabase, pipelineId)));

  if (pipelineErr) return fail("internal_error", pipelineErr.message, 500, { requestId });
  if (stagesErr) return fail("internal_error", stagesErr.message, 500, { requestId });
  if (leadsErr) return fail("internal_error", leadsErr.message, 500, { requestId });
  if (!pipeline) return fail("resource_not_found", t("Pipeline não encontrado."), 404, { requestId });

  // Contato pessoal some do board mas a linha continua no banco (spec 21, etapa
  // 8, decisão 2 — critério 4): o card não é listado e volta ao desmarcar, com
  // o histórico intacto. Filtro em memória sobre a lista já lida: o board não
  // pagina, então nada se perde por filtrar depois de ler. NUNCA `delete`.
  // No recorte por etapa (PC-096) quem deixa o contato pessoal de fora é o banco:
  // filtrar aqui deixaria a etapa com menos cards do que o total dela promete.
  const pessoais = abertura
    ? []
    : await idsDeContatosPessoais(supabase, (pipeline as Pipeline).organization_id);
  const leadsVisiveis =
    pessoais.length > 0
      ? ((leads ?? []) as Lead[]).filter(
          (l) => l.contact_id === null || !pessoais.includes(l.contact_id),
        )
      : ((leads ?? []) as Lead[]);

  const leadsWithOwner = await withOwnerAgents(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsVisiveis,
  );
  if (leadsWithOwner.error) {
    return fail("internal_error", leadsWithOwner.error, 500, { requestId });
  }

  const { data: pipelinePadrao } = await supabase
    .from("crm_pipelines")
    .select("id")
    .eq("organization_id", (pipeline as Pipeline).organization_id)
    .eq("is_default", true)
    .maybeSingle();

  const leadsComAcao = await withNextActions(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsWithOwner.leads,
    (pipelinePadrao as { id: string } | null)?.id ?? null,
  );
  if (leadsComAcao.error) {
    return fail("internal_error", leadsComAcao.error, 500, { requestId });
  }

  const leadsComScore = await withScores(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsComAcao.leads,
  );
  if (leadsComScore.error) {
    return fail("internal_error", leadsComScore.error, 500, { requestId });
  }

  // As tarefas entram NO MEIO da cadeia, e não no fim: a resposta continua
  // saindo de `withMarcadoresDoContato`, a última etapa que as cercas do quadro
  // vigiam (`kanban-atalho-conversa`, `funil-mostra-dados-do-cliente`,
  // `funil-filtro-de-tag-le-as-duas-caixas`). A ordem não muda o resultado: cada
  // etapa só acrescenta o próprio campo ao lead.
  const leadsComTarefas = await withTarefas(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsComScore.leads,
  );
  if (leadsComTarefas.error) {
    return fail("internal_error", leadsComTarefas.error, 500, { requestId });
  }

  const leadsComQualidade = await withQualidade(
    supabase,
    (pipeline as Pipeline).organization_id,
    pipelineId,
    leadsComTarefas.leads,
    new Date(),
  );

  const leadsComConversa = await withConversas(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsComQualidade.leads,
  );
  if (leadsComConversa.error) {
    return fail("internal_error", leadsComConversa.error, 500, { requestId });
  }

  const leadsComMarcadores = await withMarcadoresDoContato(
    supabase,
    (pipeline as Pipeline).organization_id,
    leadsComConversa.leads,
  );
  if (leadsComMarcadores.error) {
    return fail("internal_error", leadsComMarcadores.error, 500, { requestId });
  }

  const board: BoardData = {
    pipeline: pipeline as Pipeline,
    stages: (stages ?? []) as Stage[],
    leads: leadsComMarcadores.leads,
    ...(abertura
      ? {
          recorte: {
            completo: pedido?.inteiro === true,
            etapas: abertura.etapas,
            tags_do_negocio: abertura.tags_do_negocio,
            marcadores: abertura.marcadores,
            interesses: leadsComQualidade.interesses,
          },
        }
      : {}),
  };

  return ok(board, { requestId });
}
