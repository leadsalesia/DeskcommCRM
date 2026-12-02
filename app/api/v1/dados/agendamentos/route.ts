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

  let qConversas = supabase
    .from("conversations")
    .select("contact_id, created_at")
    .eq("organization_id", orgId)
    .eq("is_group", false)
    .limit(TETO);
  if (limites?.inicio) qConversas = qConversas.gte("created_at", limites.inicio.toISOString());
  if (limites?.fimExclusivo) qConversas = qConversas.lt("created_at", limites.fimExclusivo.toISOString());

  let qRemarcacoes = supabase
    .from("crm_lead_activities")
    .select("payload, performed_at")
    .eq("organization_id", orgId)
    .eq("type", "appointment_rescheduled")
    .limit(TETO);
  if (limites?.inicio) qRemarcacoes = qRemarcacoes.gte("performed_at", limites.inicio.toISOString());
  if (limites?.fimExclusivo) qRemarcacoes = qRemarcacoes.lt("performed_at", limites.fimExclusivo.toISOString());

  const [compromissosR, conversasR, remarcacoesR] = await Promise.all([
    supabase
      .from("calendar_appointments")
      .select(
        "id, status, lead_presence, created_by_kind, created_at, starts_at, contact_id, event_type_id, target_calendar_id",
      )
      .eq("organization_id", orgId)
      .order("created_at", { ascending: false })
      .limit(TETO),
    qConversas,
    qRemarcacoes,
  ]);
  if (compromissosR.error || conversasR.error || remarcacoesR.error)
    return fail("internal_error", t("Não foi possível calcular os agendamentos."), 500, { requestId });

  const compromissos = (compromissosR.data ?? []) as unknown as CompromissoParaAConta[];
  const conversas = (conversasR.data ?? []) as unknown as ConversaParaAConta[];
  const remarcacoes = ((remarcacoesR.data ?? []) as Array<{ payload: Record<string, unknown> | null; performed_at: string }>)
    .map((r) => ({ appointment_id: String(r.payload?.appointment_id ?? ""), quando: r.performed_at }))
    .filter((r) => r.appointment_id.length > 0);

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
    truncado: compromissos.length >= TETO || conversas.length >= TETO || remarcacoes.length >= TETO,
  };
  return ok(resposta, { requestId });
}
