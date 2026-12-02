/**
 * GET /api/v1/dados/agendamentos — a aba "Agendamentos" de Dados.
 *
 * Conversas novas × agendamentos (pela IA e pela equipe), quem pediu outro
 * horário, desmarcados, presença, desfecho e os recortes por dia, agenda, tipo,
 * dia da semana e horário. Período: os mesmos parâmetros do painel (`periodo`,
 * `de`, `ate`); sem período, tudo.
 *
 * Lê pelo client de RLS de quem pergunta (cada um vê o que já vê na Agenda e na
 * Inbox). Só contagens: nenhum nome, telefone ou texto de conversa sai daqui.
 * Nenhuma IA é chamada. A conta mora em `lib/dados/agendamentos.ts`.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import {
  contarAgendamentos,
  type CompromissoParaAConta,
  type ConversaParaAConta,
  type RespostaDosAgendamentos,
} from "@/lib/dados/agendamentos";
import { periodoDosParametros, resolverPeriodo } from "@/lib/dados/periodo";
import { diaNoFuso } from "@/lib/dados/retrato";
import { periodoNoFuso } from "@/lib/datas/periodo-no-fuso";
import { traduzir } from "@/lib/i18n/dicionario";
import { buscaEmLotes } from "@/lib/supabase/em-lotes";
import { createClient } from "@/lib/supabase/server";
import { fusoUtilizavel } from "@/lib/tempo/fusos";

export const dynamic = "force-dynamic";

/** Teto de linhas por leitura: a resposta diz `truncado` quando bate nele. */
const TETO = 20_000;

export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: "dados" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  const orgId = authz.org.orgId;
  const fuso = fusoUtilizavel(authz.org.timezone);
  const agora = new Date();
  const periodo = resolverPeriodo(periodoDosParametros(req.nextUrl.searchParams), diaNoFuso(agora, fuso));
  const limites = periodo ? periodoNoFuso(periodo.de, periodo.ate, fuso) : null;
  const supabase = await createClient();

  const COLUNAS =
    "id, status, lead_presence, created_by_kind, created_at, starts_at, contact_id, event_type_id, target_calendar_id";

  let qCompromissos = supabase
    .from("calendar_appointments")
    .select(COLUNAS)
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false })
    .limit(TETO);
  if (limites?.inicio) qCompromissos = qCompromissos.gte("created_at", limites.inicio.toISOString());
  if (limites?.fimExclusivo) qCompromissos = qCompromissos.lt("created_at", limites.fimExclusivo.toISOString());

  // "Próximos" não depende do período: a agenda daqui para frente.
  const qFuturos = supabase
    .from("calendar_appointments")
    .select(COLUNAS)
    .eq("organization_id", orgId)
    .in("status", ["pending", "confirmed"])
    .gt("starts_at", agora.toISOString())
    .order("starts_at", { ascending: true })
    .limit(TETO);

  let qConversas = supabase
    .from("conversations")
    .select("contact_id, created_at")
    .eq("organization_id", orgId)
    .eq("is_group", false)
    .order("created_at", { ascending: false })
    .limit(TETO);
  if (limites?.inicio) qConversas = qConversas.gte("created_at", limites.inicio.toISOString());
  if (limites?.fimExclusivo) qConversas = qConversas.lt("created_at", limites.fimExclusivo.toISOString());

  // A remarcação guarda o compromisso em `source_id` (módulo agenda); só a
  // sincronização do Google repete o id no `payload`, com `origin: google`.
  let qRemarcacoes = supabase
    .from("crm_lead_activities")
    .select("source_id, payload, performed_at")
    .eq("organization_id", orgId)
    .eq("type", "appointment_rescheduled")
    .eq("source_module", "agenda")
    .order("performed_at", { ascending: false })
    .limit(TETO);
  if (limites?.inicio) qRemarcacoes = qRemarcacoes.gte("performed_at", limites.inicio.toISOString());
  if (limites?.fimExclusivo) qRemarcacoes = qRemarcacoes.lt("performed_at", limites.fimExclusivo.toISOString());

  const [compromissosR, futurosR, conversasR, remarcacoesR, veTudoR] = await Promise.all([
    qCompromissos,
    qFuturos,
    qConversas,
    qRemarcacoes,
    supabase.rpc("fn_dados_ve_a_org_inteira", { p_org: orgId }),
  ]);
  if (compromissosR.error || futurosR.error || conversasR.error || remarcacoesR.error)
    return fail("internal_error", t("Não foi possível calcular os agendamentos."), 500, { requestId });

  const compromissos = (compromissosR.data ?? []) as unknown as CompromissoParaAConta[];
  const futuros = (futurosR.data ?? []) as unknown as CompromissoParaAConta[];
  const conversas = (conversasR.data ?? []) as unknown as ConversaParaAConta[];
  const linhasRemarcacao = (remarcacoesR.data ?? []) as Array<{
    source_id: string | null;
    payload: Record<string, unknown> | null;
    performed_at: string;
  }>;
  const remarcacoes = linhasRemarcacao
    .map((r) => ({
      appointment_id: String(r.source_id ?? r.payload?.appointment_id ?? ""),
      quando: r.performed_at,
      pelo_google: r.payload?.origin === "google",
    }))
    .filter((r) => r.appointment_id.length > 0);

  // A pessoa por trás de uma remarcação cujo compromisso foi marcado fora do recorte.
  const conhecidos = new Set([...compromissos, ...futuros].map((c) => c.id));
  const faltam = [...new Set(remarcacoes.map((r) => r.appointment_id).filter((id) => !conhecidos.has(id)))];
  const { data: dasRemarcacoes } = await buscaEmLotes<CompromissoParaAConta>(faltam, (lote) =>
    supabase.from("calendar_appointments").select(COLUNAS).eq("organization_id", orgId).in("id", lote),
  );

  // Nomes das agendas e dos tipos: só o `name`; falha de leitura não derruba o painel.
  const idsAgendas = [...new Set(compromissos.map((c) => c.target_calendar_id).filter((x): x is string => !!x))];
  const idsTipos = [...new Set(compromissos.map((c) => c.event_type_id).filter((x): x is string => !!x))];
  const [agendas, tipos] = await Promise.all([
    buscaEmLotes<{ id: string; name: string | null }>(idsAgendas, (lote) =>
      supabase.from("calendar_connection_calendars").select("id, name").eq("organization_id", orgId).in("id", lote),
    ),
    buscaEmLotes<{ id: string; name: string | null }>(idsTipos, (lote) =>
      supabase.from("calendar_event_types").select("id, name").eq("organization_id", orgId).in("id", lote),
    ),
  ]);
  const nomes = (linhas: Array<{ id: string; name: string | null }>) =>
    new Map(linhas.filter((l) => l.name && l.name.trim()).map((l) => [l.id, String(l.name).trim()]));

  const conta = contarAgendamentos({
    compromissos,
    futuros,
    dasRemarcacoes: dasRemarcacoes ?? [],
    conversas,
    remarcacoes,
    periodo: periodo ? { de: periodo.de, ate: periodo.ate } : null,
    agora,
    fuso,
    nomesDasAgendas: agendas.error ? new Map() : nomes(agendas.data),
    nomesDosTipos: tipos.error ? new Map() : nomes(tipos.data),
  });

  const resposta: RespostaDosAgendamentos = {
    ...conta,
    periodo,
    fuso,
    agora: agora.toISOString(),
    truncado:
      compromissos.length >= TETO ||
      futuros.length >= TETO ||
      conversas.length >= TETO ||
      linhasRemarcacao.length >= TETO,
    so_o_que_voce_ve: veTudoR.data !== true,
  };
  return ok(resposta, { requestId });
}
