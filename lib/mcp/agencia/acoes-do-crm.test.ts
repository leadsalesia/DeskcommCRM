/**
 * PC-087 · a lista de `crm_listar_acoes` bate com as rotas de `app/api/v1`.
 * Reprovou? Rode `npx tsx scripts/gerar-acoes-do-crm.ts` e commite o JSON.
 */
import { describe, expect, it } from "vitest";

import { montarCatalogo } from "../../../scripts/gerar-acoes-do-crm";
import { ACOES_DO_CRM, TETO_DE_ACOES, filtrarAcoes } from "./acoes-do-crm";
import { motivoDaRecusa } from "./caminho-da-acao";

describe("acoes-do-crm.json", () => {
  it("é igual ao que as rotas de app/api/v1 geram hoje", () => {
    expect(ACOES_DO_CRM).toEqual(montarCatalogo(process.cwd()));
  });

  it("não lista nenhuma rota que o conector recusa", () => {
    const recusadas = ACOES_DO_CRM.filter((a) => motivoDaRecusa(a.caminho.replace(/\[[^\]]+\]/g, "x")) !== null);
    expect(recusadas).toEqual([]);
  });

  it("traz as telas que motivaram o pedido (automação, modelos, funis, agentes)", () => {
    const caminhos = ACOES_DO_CRM.map((a) => a.caminho);
    expect(caminhos).toContain("/api/v1/automation-rules");
    expect(caminhos).toContain("/api/v1/message-templates");
    expect(caminhos).toContain("/api/v1/pipelines");
    expect(caminhos).toContain("/api/v1/ai/agents");
  });
});

describe("filtrarAcoes", () => {
  it("sem filtro devolve só os grupos", () => {
    const r = filtrarAcoes(ACOES_DO_CRM, "");
    expect(r.acoes).toBeUndefined();
    expect(r.grupos?.some((g) => g.grupo === "automation-rules")).toBe(true);
  });
  it("com filtro devolve as rotas que contêm o termo, até o teto", () => {
    const r = filtrarAcoes(ACOES_DO_CRM, "automation-rules");
    expect(r.acoes?.every((a) => a.caminho.includes("automation-rules"))).toBe(true);
    expect(filtrarAcoes(ACOES_DO_CRM, "/api/v1").acoes?.length).toBeLessThanOrEqual(TETO_DE_ACOES);
  });
});
