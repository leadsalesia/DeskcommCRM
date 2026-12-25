/**
 * PC-105 — o escritório cria chave de atendente, com validade; quem administra a
 * instalação cria sem limite. A trava do banco está em
 * `tests/invariants/chave-do-escritorio-tem-limite.test.ts`.
 */
import { readFileSync } from "node:fs";

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({ role: vi.fn(), inserir: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: deps.role }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ from: () => ({ insert: deps.inserir }) }),
}));

import { POST } from "@/app/api/v1/settings/api-tokens/route";
import { ESCOPOS_DO_ESCRITORIO, MAX_DIAS_DA_CHAVE_DO_ESCRITORIO } from "@/lib/api-tokens/limite-do-escritorio";

const criar = (scopes: string[], expires_in_days?: number) =>
  POST(
    new NextRequest("http://x/api/v1/settings/api-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "integracao", scopes, ...(expires_in_days ? { expires_in_days } : {}) }),
    }),
  );
const quem = (user: Record<string, unknown>) =>
  deps.role.mockResolvedValue({
    ok: true,
    user: { id: "u", idioma: "pt-BR", is_platform_admin: false, platform_admin_scope: null, ...user },
    org: { orgId: "org", role: "admin" },
  });
const DONO = { is_platform_admin: true, platform_admin_scope: "full" };
const AMPLA = ["mcp:read", "mcp:write", "role:admin", "config:write"];

beforeEach(() => {
  vi.clearAllMocks();
  deps.inserir.mockReturnValue({
    select: () => ({ single: async () => ({ data: { id: "k", name: "integracao" }, error: null }) }),
  });
  quem({});
});

describe("criar chave de API", () => {
  it("admin do escritório: a chave ampla é recusada antes de gravar", async () => {
    const res = await criar(AMPLA, 30);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { details: unknown } }).error.details).toEqual({ scopes: ["role:admin", "config:write"] });
    expect(deps.inserir).not.toHaveBeenCalled();
  });

  it("admin do escritório: sem validade ou acima do prazo, não cria", async () => {
    expect((await criar(["mcp:read"])).status).toBe(422);
    expect((await criar(["mcp:read"], 91)).status).toBe(422);
    expect(deps.inserir).not.toHaveBeenCalled();
  });

  it("controle: com o que cabe e validade, cria", async () => {
    expect((await criar([...ESCOPOS_DO_ESCRITORIO], 90)).status).toBe(201);
    expect(deps.inserir).toHaveBeenCalledOnce();
  });

  it("quem administra a instalação cria a chave ampla, também em acompanhamento com acesso total", async () => {
    quem(DONO);
    expect((await criar(AMPLA)).status).toBe(201);
    quem({ ...DONO, support: { status: "active", access_mode: "full" } });
    expect((await criar(AMPLA)).status).toBe(201);
    quem({ ...DONO, support: { status: "active", access_mode: "support_readonly" } });
    expect((await criar(AMPLA)).status).toBe(403);
  });
});

it("o banco cobra a mesma lista e o mesmo prazo, na migration e no baseline", () => {
  const migration = readFileSync("supabase/migrations/20261225100000_9066_chave_do_escritorio_tem_limite.sql", "utf8");
  const baseline = readFileSync("supabase/baseline.sql", "utf8");
  for (const sql of [migration, baseline.slice(baseline.lastIndexOf("create or replace function public.fn_api_tokens_limite_do_escritorio()"))]) {
    const lista = /where s not in \(([^)]*)\)/.exec(sql)?.[1] ?? "";
    expect([...lista.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual([...ESCOPOS_DO_ESCRITORIO].sort());
    expect(sql).toContain(`interval '${MAX_DIAS_DA_CHAVE_DO_ESCRITORIO} days 1 hour'`);
  }
});
