import { describe, expect, it } from "vitest";

import { diasUteisDaJanela, fimDaJanelaDeDiasUteis } from "./janela-dias-uteis";

const SP = "America/Sao_Paulo";

describe("diasUteisDaJanela — a chave por organização", () => {
  it("ausente, nula, torta ou fora da faixa = desligada", () => {
    expect(diasUteisDaJanela(null)).toBeNull();
    expect(diasUteisDaJanela({})).toBeNull();
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: "5" })).toBeNull();
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: 0 })).toBeNull();
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: 31 })).toBeNull();
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: 2.5 })).toBeNull();
  });
  it("inteiro de 1 a 30 = ligada", () => {
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: 5 })).toBe(5);
    expect(diasUteisDaJanela({ agenda_google_janela_dias_uteis: 1 })).toBe(1);
  });
});

describe("fimDaJanelaDeDiasUteis — hoje mais N dias úteis, no fuso da organização", () => {
  it("segunda → fecha no fim da segunda seguinte", () => {
    // seg 14/12/2026 15h em SP
    const fim = fimDaJanelaDeDiasUteis(new Date("2026-12-14T18:00:00Z"), 5, SP);
    expect(fim.toISOString()).toBe("2026-12-22T03:00:00.000Z"); // 22/12 00:00 em SP
  });
  it("sexta → pula o fim de semana e fecha na sexta seguinte", () => {
    const fim = fimDaJanelaDeDiasUteis(new Date("2026-12-18T12:00:00Z"), 5, SP);
    expect(fim.toISOString()).toBe("2026-12-26T03:00:00.000Z");
  });
  it("sábado → conta a partir de segunda", () => {
    const fim = fimDaJanelaDeDiasUteis(new Date("2026-12-19T12:00:00Z"), 5, SP);
    expect(fim.toISOString()).toBe("2026-12-26T03:00:00.000Z");
  });
  it("23h30 em SP já é o dia seguinte em UTC, e o dia que vale é o LOCAL", () => {
    // seg 14/12 23h30 em SP = ter 15/12 02h30 UTC
    const fim = fimDaJanelaDeDiasUteis(new Date("2026-12-15T02:30:00Z"), 5, SP);
    expect(fim.toISOString()).toBe("2026-12-22T03:00:00.000Z");
  });
  it("um dia útil numa quinta → fecha no fim da sexta", () => {
    const fim = fimDaJanelaDeDiasUteis(new Date("2026-12-17T12:00:00Z"), 1, SP);
    expect(fim.toISOString()).toBe("2026-12-19T03:00:00.000Z");
  });
});
