/**
 * PC-073 — a tela de padrões de resposta lê o envelope `{ data }` das rotas.
 *
 * Em 14/12/2026 a tela em Configurações › Atendimento caiu em "Algo deu errado"
 * (`g.map is not a function`) assim que a primeira organização teve padrões:
 * as rotas `/api/v1/ai/padroes` respondem por `ok()` (envelope `{ data }`) e o
 * `apiClient` não desembrulha — a tela tratava o envelope como a lista. Criar,
 * editar e mudar estado tinham o mesmo defeito.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const FORM = readFileSync("app/app/settings/atendimento/_padroes-de-resposta-form.tsx", "utf8");
const LISTA = readFileSync("app/api/v1/ai/padroes/route.ts", "utf8");
const UM = readFileSync("app/api/v1/ai/padroes/[id]/route.ts", "utf8");

describe("tela de padrões × envelope da API", () => {
  it("as rotas respondem pelo ok() (envelope { data })", () => {
    expect(LISTA).toMatch(/return ok\(/);
    expect(UM).toMatch(/return ok\(/);
  });

  it("nenhuma chamada da tela tipa a resposta como o padrão cru", () => {
    expect(FORM).not.toMatch(/apiClient\.(get|post|patch)<PadraoDaTela(\[\])?>/);
  });

  it("as três chamadas que devolvem padrão leem .data", () => {
    expect(FORM).toMatch(/apiClient\s*\.get<\{ data: PadraoDaTela\[\] \}>\("\/api\/v1\/ai\/padroes"\)/);
    expect(FORM.match(/apiClient\.(post|patch)<\{ data: PadraoDaTela \}>/g)?.length).toBe(3);
  });
});
