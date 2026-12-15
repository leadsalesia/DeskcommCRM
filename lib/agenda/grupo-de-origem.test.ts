import { describe, expect, it, vi } from "vitest";

import { hashDoTelefone } from "@/lib/channels/abordagem-de-grupo/regras";

import { lerRotulos, rotuloDoGrupoDeOrigem } from "./grupo-de-origem";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

const SEGREDO = "segredo-de-teste";
const ORG = "00000000-0000-4000-8000-000000000001";
const GRUPO = "120363000000000001@g.us";

function adminFalso(linhas: { abordagem?: unknown; config?: unknown; falha?: boolean }) {
  const filtros: Array<[string, string, unknown]> = [];
  const from = (tabela: string) => {
    const q = {
      select: () => q,
      eq: (col: string, v: unknown) => {
        filtros.push([tabela, col, v]);
        return q;
      },
      maybeSingle: async () => {
        if (linhas.falha) throw new Error("boom");
        return { data: tabela === "abordagens_de_grupo" ? linhas.abordagem ?? null : linhas.config ?? null };
      },
    };
    return q;
  };
  return { cliente: { from } as never, filtros };
}

describe("lerRotulos", () => {
  it("guarda só textos curtos e não vazios", () => {
    expect(lerRotulos({ a: " Grupo  5 ", b: "", c: 3, d: "x".repeat(41) })).toEqual({ a: "Grupo 5" });
    expect(lerRotulos(null)).toEqual({});
    expect(lerRotulos(["Grupo 1"])).toEqual({});
  });
});

describe("rotuloDoGrupoDeOrigem", () => {
  it("acha o grupo pelo HMAC do telefone (com ou sem o 9) e devolve o rótulo", async () => {
    const hash = hashDoTelefone("5531988887777", SEGREDO);
    const { cliente, filtros } = adminFalso({
      abordagem: { group_chat_id: GRUPO },
      config: { rotulos: { [GRUPO]: "Grupo 5" } },
    });
    expect(await rotuloDoGrupoDeOrigem(cliente, ORG, "+55 (31) 8888-7777", SEGREDO)).toBe("Grupo 5");
    expect(filtros).toContainEqual(["abordagens_de_grupo", "telefone_hash", hash]);
    expect(filtros).toContainEqual(["abordagens_de_grupo", "organization_id", ORG]);
    expect(filtros).toContainEqual(["abordagem_grupo_config", "organization_id", ORG]);
  });

  it("contato que não veio de grupo, grupo sem rótulo ou falha: null", async () => {
    expect(await rotuloDoGrupoDeOrigem(adminFalso({}).cliente, ORG, "5531988887777", SEGREDO)).toBeNull();
    expect(
      await rotuloDoGrupoDeOrigem(
        adminFalso({ abordagem: { group_chat_id: GRUPO }, config: { rotulos: {} } }).cliente,
        ORG,
        "5531988887777",
        SEGREDO,
      ),
    ).toBeNull();
    expect(await rotuloDoGrupoDeOrigem(adminFalso({ falha: true }).cliente, ORG, "5531988887777", SEGREDO)).toBeNull();
    expect(await rotuloDoGrupoDeOrigem(adminFalso({}).cliente, ORG, null, SEGREDO)).toBeNull();
  });
});
