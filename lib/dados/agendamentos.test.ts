import { describe, expect, it } from "vitest";

import { contarAgendamentos, type CompromissoParaAConta, type EntradaDaConta } from "./agendamentos";

const FUSO = "America/Sao_Paulo";
const AGORA = new Date("2026-12-01T18:00:00.000Z"); // 15h em São Paulo, terça

function c(p: Partial<CompromissoParaAConta> & { id: string }): CompromissoParaAConta {
  return {
    status: "confirmed",
    lead_presence: "aguardando",
    created_by_kind: "ai",
    created_at: "2026-11-30T13:00:00.000Z",
    starts_at: "2026-12-02T15:00:00.000Z",
    contact_id: `contato-${p.id}`,
    event_type_id: "tipo-1",
    target_calendar_id: "agenda-a",
    ...p,
  };
}

function entrada(p: Partial<EntradaDaConta>): EntradaDaConta {
  return {
    compromissos: [],
    futuros: [],
    dasRemarcacoes: [],
    remarcacoes: [],
    conversas: [],
    periodo: null,
    agora: AGORA,
    fuso: FUSO,
    nomesDasAgendas: new Map([["agenda-a", "Agenda A"]]),
    nomesDosTipos: new Map([["tipo-1", "Ligação"]]),
    ...p,
  };
}

describe("contarAgendamentos", () => {
  it("separa IA, equipe e outros; evento importado do Google não é agendamento", () => {
    const r = contarAgendamentos(
      entrada({
        compromissos: [
          c({ id: "1" }),
          c({ id: "2" }),
          c({ id: "3", created_by_kind: "user" }),
          c({ id: "4", created_by_kind: "contact" }),
          c({ id: "5", created_by_kind: "sync" }),
        ],
      }),
    );
    expect(r.agendamentos).toBe(4);
    expect(r.pela_ia).toBe(2);
    expect(r.pela_equipe).toBe(1);
    expect(r.por_outros).toBe(1);
  });

  it("a conversão conta só quem teve conversa nova — nunca passa de 100%", () => {
    const r = contarAgendamentos(
      entrada({
        compromissos: [
          c({ id: "1", contact_id: "p0" }),
          c({ id: "2", contact_id: "antigo-1" }),
          c({ id: "3", contact_id: "antigo-2" }),
        ],
        conversas: Array.from({ length: 4 }, (_, i) => ({ contact_id: `p${i}`, created_at: "2026-11-30T12:00:00Z" })),
      }),
    );
    expect(r.pela_ia).toBe(3);
    expect(r.conversas_novas_agendadas_pela_ia).toBe(1);
    expect(r.conversao_ia_pct).toBe(25);
  });

  it("sem conversa nova, a conversão é nula (não 0% nem infinito)", () => {
    expect(contarAgendamentos(entrada({ compromissos: [c({ id: "1" })] })).conversao_ia_pct).toBeNull();
  });

  it("pediram outro horário conta PESSOAS, juntando remarcação e 'não vai'", () => {
    const r = contarAgendamentos(
      entrada({
        compromissos: [
          c({ id: "1", contact_id: "ana" }),
          c({ id: "2", contact_id: "ana", lead_presence: "nao_vai" }),
          c({ id: "3", contact_id: "bia", lead_presence: "nao_vai" }),
          c({ id: "4", contact_id: "caio" }),
        ],
        dasRemarcacoes: [c({ id: "9", contact_id: "davi", created_at: "2026-10-01T12:00:00Z" })],
        remarcacoes: [
          { appointment_id: "1", quando: "2026-12-01T10:00:00Z", pelo_google: false },
          { appointment_id: "1", quando: "2026-12-01T11:00:00Z", pelo_google: false },
          // marcado fora do recorte: a pessoa vem de `dasRemarcacoes`
          { appointment_id: "9", quando: "2026-12-01T11:00:00Z", pelo_google: false },
          // o escritório moveu no Google: remarcado, mas não "pediu"
          { appointment_id: "4", quando: "2026-12-01T12:00:00Z", pelo_google: true },
        ],
      }),
    );
    expect(r.remarcados).toBe(3);
    expect(r.disseram_que_nao_vao).toBe(2);
    expect(r.pessoas_pediram_outro_horario).toBe(3); // ana, bia e davi
  });

  it("o período recorta pelo dia em que foi MARCADO, no fuso da organização", () => {
    const r = contarAgendamentos(
      entrada({
        periodo: { de: "2026-12-01", ate: "2026-12-01" },
        compromissos: [
          // 01/12 00:30 em UTC = 30/11 21:30 em São Paulo: fica de fora
          c({ id: "1", created_at: "2026-12-01T00:30:00Z" }),
          c({ id: "2", created_at: "2026-12-01T12:00:00Z" }),
        ],
      }),
    );
    expect(r.agendamentos).toBe(1);
    expect(r.por_dia).toEqual([{ dia: "2026-12-01", ia: 1, equipe: 0, outros: 0 }]);
    expect(r.por_dia_cortado).toBe(false);
  });

  it("desmarcado sai da presença e do desfecho; o que passou sem registro aparece", () => {
    const r = contarAgendamentos(
      entrada({
        compromissos: [
          c({ id: "1", status: "cancelled", lead_presence: "confirmada" }),
          c({ id: "2", starts_at: "2026-12-01T12:00:00Z", lead_presence: "confirmada" }),
          c({ id: "3", starts_at: "2026-11-30T19:00:00Z", status: "completed" }),
          c({ id: "4", starts_at: "2026-11-30T19:40:00Z", status: "no_show" }),
        ],
      }),
    );
    expect(r.desmarcados).toBe(1);
    expect(r.presenca.confirmada).toBe(1);
    expect(r.desfecho).toEqual({ ja_passaram: 3, compareceram: 1, faltaram: 1, sem_registro: 1 });
  });

  it("próximos vem da lista própria e conta só os ativos do futuro", () => {
    const r = contarAgendamentos(
      entrada({
        periodo: { de: "2026-11-01", ate: "2026-11-02" },
        futuros: [
          c({ id: "1", starts_at: "2026-12-01T20:00:00Z" }), // hoje 17h
          c({ id: "2", starts_at: "2026-12-05T15:00:00Z" }),
          c({ id: "3", starts_at: "2026-12-20T15:00:00Z" }),
          c({ id: "4", starts_at: "2026-12-03T15:00:00Z", status: "cancelled" }),
        ],
      }),
    );
    expect(r.agendamentos).toBe(0);
    expect(r.proximos).toEqual({ total: 3, hoje: 1, proximos_7_dias: 2 });
  });

  it("agrupa por agenda, tipo, dia da semana e hora no fuso", () => {
    const r = contarAgendamentos(
      entrada({
        compromissos: [
          c({ id: "1", starts_at: "2026-12-02T15:00:00Z" }), // quarta 12h
          c({ id: "2", starts_at: "2026-12-02T15:20:00Z", target_calendar_id: null }),
        ],
      }),
    );
    expect(r.por_agenda).toEqual([
      { id: "", nome: null, total: 1 },
      { id: "agenda-a", nome: "Agenda A", total: 1 },
    ]);
    expect(r.por_tipo).toEqual([{ id: "tipo-1", nome: "Ligação", total: 2 }]);
    expect(r.por_dia_da_semana[3]).toBe(2);
    expect(r.por_hora[12]).toBe(2);
    expect(r.antecedencia_mediana_horas).toBe(50.2);
  });

  it("antecedência ignora o remarcado; gráfico por dia avisa quando corta", () => {
    const r = contarAgendamentos(
      entrada({
        periodo: { de: "2026-08-01", ate: "2026-12-01" },
        compromissos: [c({ id: "1" }), c({ id: "2", starts_at: "2026-12-30T15:00:00Z" })],
        remarcacoes: [{ appointment_id: "2", quando: "2026-12-01T10:00:00Z", pelo_google: false }],
      }),
    );
    expect(r.antecedencia_mediana_horas).toBe(50);
    expect(r.por_dia_cortado).toBe(true);
    expect(r.por_dia).toHaveLength(61);
  });
});
