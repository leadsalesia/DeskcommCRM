/**
 * AGENDAMENTOS EM DADOS — a conta pura (sem banco) da aba "Agendamentos".
 *
 * Responde, para o período escolhido no painel (ou "Tudo"):
 *
 * - quantas conversas novas chegaram e quantos agendamentos saíram delas,
 *   separando os que a IA marcou dos que a equipe marcou;
 * - quantas pessoas pediram outro horário (remarcação de fato, ou "não vou"
 *   registrado na presença) e quantos foram desmarcados;
 * - a presença (confirmada, aguardando, não vai) e o desfecho dos que já
 *   passaram (compareceu, faltou, sem registro);
 * - por dia, por agenda, por tipo de atendimento, por dia da semana e por
 *   horário, e a antecedência (de marcar até o horário).
 *
 * ─── A régua de cada número ──────────────────────────────────────────────────
 *
 * - Um agendamento entra no período pela data em que FOI MARCADO
 *   (`created_at`), no fuso da organização — é a régua de "quantos a IA marcou
 *   esta semana". O horário da ligação (`starts_at`) só decide o desfecho e os
 *   "próximos".
 * - "Pediram outro horário" conta PESSOAS (contato), não compromissos: quem
 *   remarcou duas vezes conta uma. Junta duas fontes, porque o CRM registra a
 *   troca de dois jeitos: a remarcação da mesma linha (atividade
 *   `appointment_rescheduled`, pela data em que foi remarcado) e a presença
 *   "não vai" (que a IA grava quando a pessoa diz que não vai ou pede para
 *   remarcar). Remarcação que veio do Google é o escritório mudando o horário:
 *   entra em "remarcados", não em "pediram".
 * - "Conversa nova" é a 1ª conversa da pessoa naquele número (lead antigo que
 *   volta não abre conversa). A taxa conta só os agendamentos da IA de quem
 *   teve conversa nova no período — por isso nunca passa de 100%.
 * - Evento importado do Google (`sync`) não é agendamento e fica fora. Quem
 *   marcou pela página pública (`contact`) ou o sistema vai para "outros".
 * - "Próximos" ignora o período: é o que está na agenda daqui para frente.
 * - Nada de nome, telefone ou texto de conversa: só contagens.
 */
import { diaNoFuso, somarDias } from "@/lib/dados/retrato";

export type QuemMarcou = "ia" | "equipe" | "outros";

export interface CompromissoParaAConta {
  id: string;
  status: string;
  lead_presence: string | null;
  created_by_kind: string | null;
  created_at: string;
  starts_at: string;
  contact_id: string | null;
  event_type_id: string | null;
  target_calendar_id: string | null;
}

export interface RemarcacaoParaAConta {
  appointment_id: string;
  quando: string;
  /** Veio da sincronização com o Google: o escritório mudou o horário. */
  pelo_google: boolean;
}

export interface ConversaParaAConta {
  contact_id: string | null;
  created_at: string;
}

export interface EntradaDaConta {
  /** Compromissos marcados no período (ou todos, em "Tudo"). */
  compromissos: CompromissoParaAConta[];
  /** Compromissos ativos com horário daqui para frente (sem recorte de período). */
  futuros: CompromissoParaAConta[];
  /** Compromissos citados nas remarcações e que estão fora do recorte (para achar a pessoa). */
  dasRemarcacoes: CompromissoParaAConta[];
  /** Remarcações (`appointment_rescheduled`) JÁ recortadas pelo período. */
  remarcacoes: RemarcacaoParaAConta[];
  /** Conversas novas JÁ recortadas pelo período (sem grupo). */
  conversas: ConversaParaAConta[];
  /** Dias `AAAA-MM-DD` inclusivos; nulo = "Tudo". */
  periodo: { de: string; ate: string } | null;
  agora: Date;
  fuso: string;
  nomesDasAgendas: Map<string, string>;
  nomesDosTipos: Map<string, string>;
}

export interface Contagem {
  id: string;
  nome: string | null;
  total: number;
}

/** O que `GET /api/v1/dados/agendamentos` devolve. */
export interface RespostaDosAgendamentos extends ContaDosAgendamentos {
  periodo: { atalho: string; de: string; ate: string } | null;
  fuso: string;
  agora: string;
  truncado: boolean;
  /** Quem não é gerente vê só o que a RLS entrega (os seus): a tela avisa. */
  so_o_que_voce_ve: boolean;
}

export interface ContaDosAgendamentos {
  conversas_novas: number;
  pessoas_com_conversa_nova: number;
  agendamentos: number;
  pela_ia: number;
  pela_equipe: number;
  por_outros: number;
  pessoas_agendadas: number;
  /** Pessoas com conversa nova que a IA agendou no período. */
  conversas_novas_agendadas_pela_ia: number;
  /** % das pessoas com conversa nova que a IA agendou (nulo sem conversa). */
  conversao_ia_pct: number | null;
  desmarcados: number;
  remarcados: number;
  disseram_que_nao_vao: number;
  pessoas_pediram_outro_horario: number;
  presenca: { confirmada: number; aguardando: number; nao_vai: number; sem_registro: number };
  desfecho: { ja_passaram: number; compareceram: number; faltaram: number; sem_registro: number };
  proximos: { total: number; hoje: number; proximos_7_dias: number };
  antecedencia_mediana_horas: number | null;
  por_dia: Array<{ dia: string; ia: number; equipe: number; outros: number }>;
  /** O gráfico por dia mostra só os últimos 60 dias do período. */
  por_dia_cortado: boolean;
  por_agenda: Contagem[];
  por_tipo: Contagem[];
  /** 0 = domingo … 6 = sábado, pelo horário da ligação, no fuso da organização. */
  por_dia_da_semana: number[];
  /** 0..23, pelo horário da ligação, no fuso da organização. */
  por_hora: number[];
}

const ATIVOS = new Set(["pending", "confirmed"]);

export function quemMarcou(kind: string | null): QuemMarcou {
  if (kind === "ai") return "ia";
  if (kind === "user") return "equipe";
  return "outros";
}

/** Evento importado do Google não é agendamento. */
export function eAgendamento(c: { created_by_kind: string | null }): boolean {
  return c.created_by_kind !== "sync";
}

function partesNoFuso(instante: Date, fuso: string): { diaDaSemana: number; hora: number } {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: fuso, weekday: "short", hour: "2-digit", hourCycle: "h23" });
  const partes = fmt.formatToParts(instante);
  const dia = partes.find((p) => p.type === "weekday")?.value ?? "Sun";
  const hora = Number(partes.find((p) => p.type === "hour")?.value ?? "0");
  const semana = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(dia);
  return { diaDaSemana: semana < 0 ? 0 : semana, hora: Number.isFinite(hora) ? hora % 24 : 0 };
}

function mediana(valores: number[]): number | null {
  if (valores.length === 0) return null;
  const v = [...valores].sort((a, b) => a - b);
  const meio = Math.floor(v.length / 2);
  return v.length % 2 ? v[meio]! : (v[meio - 1]! + v[meio]!) / 2;
}

function contar(chaves: Array<string | null>, nomes: Map<string, string>): Contagem[] {
  const m = new Map<string, number>();
  for (const k of chaves) {
    const chave = k ?? "";
    m.set(chave, (m.get(chave) ?? 0) + 1);
  }
  return [...m]
    .map(([id, total]) => ({ id, nome: id ? (nomes.get(id) ?? null) : null, total }))
    .sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
}

function noPeriodo(instante: string, periodo: EntradaDaConta["periodo"], fuso: string): boolean {
  if (!periodo) return true;
  const dia = diaNoFuso(new Date(instante), fuso);
  return dia >= periodo.de && dia <= periodo.ate;
}

export function contarAgendamentos(e: EntradaDaConta): ContaDosAgendamentos {
  const agora = e.agora.getTime();
  const hoje = diaNoFuso(e.agora, e.fuso);
  const daqui7 = somarDias(hoje, 6);

  const doPeriodo = e.compromissos.filter((c) => eAgendamento(c) && noPeriodo(c.created_at, e.periodo, e.fuso));
  const pelaIa = doPeriodo.filter((c) => quemMarcou(c.created_by_kind) === "ia");
  const pelaEquipe = doPeriodo.filter((c) => quemMarcou(c.created_by_kind) === "equipe").length;
  const pessoas = new Set(doPeriodo.map((c) => c.contact_id).filter((c): c is string => !!c));

  const pessoasConversa = new Set(e.conversas.map((c) => c.contact_id).filter((c): c is string => !!c));
  const novasAgendadasPelaIa = new Set(
    pelaIa.map((c) => c.contact_id).filter((c): c is string => !!c && pessoasConversa.has(c)),
  );

  // Remarcações: compromissos distintos, e as pessoas por trás deles.
  const porId = new Map([...e.dasRemarcacoes, ...e.compromissos].map((c) => [c.id, c]));
  // Remarcação feita no Google (o escritório mudou) e evento importado não contam.
  const remarcacoes = e.remarcacoes.filter(
    (r) => !r.pelo_google && porId.get(r.appointment_id)?.created_by_kind !== "sync",
  );
  const remarcados = new Set(remarcacoes.map((r) => r.appointment_id));
  const pediramOutro = new Set<string>();
  for (const r of remarcacoes) {
    const c = porId.get(r.appointment_id);
    pediramOutro.add(c?.contact_id ? `c:${c.contact_id}` : `a:${r.appointment_id}`);
  }
  const naoVao = doPeriodo.filter((c) => c.lead_presence === "nao_vai");
  for (const c of naoVao) pediramOutro.add(c.contact_id ? `c:${c.contact_id}` : `a:${c.id}`);

  const naoCancelados = doPeriodo.filter((c) => c.status !== "cancelled");
  const presenca = { confirmada: 0, aguardando: 0, nao_vai: 0, sem_registro: 0 };
  for (const c of naoCancelados) {
    if (c.lead_presence === "confirmada") presenca.confirmada++;
    else if (c.lead_presence === "aguardando") presenca.aguardando++;
    else if (c.lead_presence === "nao_vai") presenca.nao_vai++;
    else presenca.sem_registro++;
  }

  const passaram = naoCancelados.filter((c) => Date.parse(c.starts_at) <= agora);
  const desfecho = {
    ja_passaram: passaram.length,
    compareceram: passaram.filter((c) => c.status === "completed").length,
    faltaram: passaram.filter((c) => c.status === "no_show").length,
    sem_registro: passaram.filter((c) => c.status !== "completed" && c.status !== "no_show").length,
  };

  const futuros = e.futuros.filter((c) => eAgendamento(c) && ATIVOS.has(c.status) && Date.parse(c.starts_at) > agora);
  const proximos = {
    total: futuros.length,
    hoje: futuros.filter((c) => diaNoFuso(new Date(c.starts_at), e.fuso) === hoje).length,
    proximos_7_dias: futuros.filter((c) => diaNoFuso(new Date(c.starts_at), e.fuso) <= daqui7).length,
  };

  // Antecedência: o remarcado mudou de horário depois de marcado e distorceria a conta.
  const antecedencias = naoCancelados
    .filter((c) => !remarcados.has(c.id))
    .map((c) => (Date.parse(c.starts_at) - Date.parse(c.created_at)) / 3_600_000)
    .filter((h) => Number.isFinite(h) && h >= 0);
  const med = mediana(antecedencias);

  // Por dia de marcação: os dias do período (ou do 1º agendamento até hoje), no máximo os últimos 61.
  const diasMarcados = doPeriodo.map((c) => diaNoFuso(new Date(c.created_at), e.fuso));
  let de = e.periodo?.de ?? (diasMarcados.length ? diasMarcados.reduce((a, b) => (a < b ? a : b)) : hoje);
  const ate = e.periodo?.ate ?? hoje;
  let cortado = false;
  if (somarDias(de, 60) < ate) {
    de = somarDias(ate, -60);
    cortado = true;
  }
  const porDia = new Map<string, { ia: number; equipe: number; outros: number }>();
  for (let d = de; d <= ate; d = somarDias(d, 1)) porDia.set(d, { ia: 0, equipe: 0, outros: 0 });
  for (const c of doPeriodo) {
    const linha = porDia.get(diaNoFuso(new Date(c.created_at), e.fuso));
    if (linha) linha[quemMarcou(c.created_by_kind)]++;
  }

  const porDiaDaSemana = [0, 0, 0, 0, 0, 0, 0];
  const porHora = Array.from({ length: 24 }, () => 0);
  for (const c of naoCancelados) {
    const p = partesNoFuso(new Date(c.starts_at), e.fuso);
    porDiaDaSemana[p.diaDaSemana]!++;
    porHora[p.hora]!++;
  }

  return {
    conversas_novas: e.conversas.length,
    pessoas_com_conversa_nova: pessoasConversa.size,
    agendamentos: doPeriodo.length,
    pela_ia: pelaIa.length,
    pela_equipe: pelaEquipe,
    por_outros: doPeriodo.length - pelaIa.length - pelaEquipe,
    pessoas_agendadas: pessoas.size,
    conversas_novas_agendadas_pela_ia: novasAgendadasPelaIa.size,
    conversao_ia_pct:
      pessoasConversa.size > 0 ? Math.round((novasAgendadasPelaIa.size / pessoasConversa.size) * 1000) / 10 : null,
    desmarcados: doPeriodo.filter((c) => c.status === "cancelled").length,
    remarcados: remarcados.size,
    disseram_que_nao_vao: naoVao.length,
    pessoas_pediram_outro_horario: pediramOutro.size,
    presenca,
    desfecho,
    proximos,
    antecedencia_mediana_horas: med === null ? null : Math.round(med * 10) / 10,
    por_dia: [...porDia].map(([dia, v]) => ({ dia, ...v })),
    por_dia_cortado: cortado,
    por_agenda: contar(naoCancelados.map((c) => c.target_calendar_id), e.nomesDasAgendas),
    por_tipo: contar(naoCancelados.map((c) => c.event_type_id), e.nomesDosTipos),
    por_dia_da_semana: porDiaDaSemana,
    por_hora: porHora,
  };
}
