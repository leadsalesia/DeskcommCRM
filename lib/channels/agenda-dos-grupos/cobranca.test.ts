import { describe, expect, it } from "vitest";

import { acaoDaAgenciaCobrada, TOKENS_POR_ACAO_DA_AGENCIA } from "./cobranca";

describe("cobrança da agência na agenda dos grupos", () => {
  it("30 mil tokens por ação (decisão de 20/12)", () => {
    expect(TOKENS_POR_ACAO_DA_AGENCIA).toBe(30_000);
  });
  it("conta só escrita bem-sucedida nas rotas da agenda", () => {
    expect(acaoDaAgenciaCobrada("POST", "/api/v1/agenda-dos-grupos/postagens", 201)).toBe(true);
    expect(acaoDaAgenciaCobrada("DELETE", "/api/v1/agenda-dos-grupos/postagens/x?serie=1", 200)).toBe(true);
    expect(acaoDaAgenciaCobrada("GET", "/api/v1/agenda-dos-grupos/postagens", 200)).toBe(false);
    expect(acaoDaAgenciaCobrada("POST", "/api/v1/agenda-dos-grupos/postagens", 400)).toBe(false);
    expect(acaoDaAgenciaCobrada("POST", "/api/v1/agenda-dos-gruposx", 201)).toBe(false);
    expect(acaoDaAgenciaCobrada("POST", "/api/v1/leads", 201)).toBe(false);
  });
});
