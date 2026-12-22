/**
 * O CÓDIGO DE RECUPERAÇÃO TEM DE ABRIR A CONTA.
 *
 * O defeito: `hashRecoveryCode` devolvia `Buffer`. O PostgREST recebe JSON, e
 * `JSON.stringify(Buffer)` é `{"type":"Buffer","data":[…]}` — foi isso que o banco
 * guardou, e nenhuma busca casava. Por isso o banco de mentira daqui passa toda
 * linha por JSON, como a rede faz: um mapa em memória com o objeto cru ficaria
 * verde com o defeito dentro.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Linha = { id: string; user_id: string; code_hash: string; used_at: string | null };

const e = vi.hoisted(() => ({
  linhas: [] as Array<Record<string, unknown>>,
  emDivida: false,
  temFator: true,
  limitado: false,
  erroAoApagarFator: null as string | null,
  fatoresApagados: [] as string[],
  destino: null as string | null,
  cabecalhos: {} as Record<string, string>,
  contasAntes: 0,
}));

vi.mock("next/headers", () => ({ headers: async () => new Headers(e.cabecalhos) }));
vi.mock("next/navigation", () => ({
  redirect: (para: string) => {
    e.destino = para;
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}), isServiceRoleConfigured: () => true }));
vi.mock("@/lib/branding/saida", () => ({ marcaDaSaida: async () => ({ nome: "X" }) }));
vi.mock("@/lib/auth/server", () => ({ mfaEmDivida: async () => e.emDivida }));
vi.mock("@/lib/auth/rate-limit", () => ({
  AUTH_LIMITS: { recovery_code: { ip: 20, id: 10, windowSec: 600 } },
  authRateLimited: async () => e.limitado,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "u1" } } }),
      mfa: {
        listFactors: async () => ({ data: { totp: e.temFator ? [{ id: "f1", status: "verified" }] : [] } }),
      },
    },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    auth: {
      admin: {
        listUsers: async ({ page, perPage }: { page: number; perPage: number }) => {
          const todas = Array.from({ length: e.contasAntes }, (_, i) => ({ id: `x${i}`, email: `x${i}@x.test` }));
          todas.push({ id: "u1", email: "dono@x.test" });
          return { data: { users: todas.slice((page - 1) * perPage, page * perPage) }, error: null };
        },
        mfa: {
          listFactors: async () => ({ data: { factors: [{ id: "f1" }] }, error: null }),
          deleteFactor: async ({ id }: { id: string }) => {
            if (e.erroAoApagarFator) return { data: null, error: { message: e.erroAoApagarFator } };
            e.fatoresApagados.push(id);
            return { data: {}, error: null };
          },
        },
      },
    },
    from: () => tabela(),
  }),
}));

/** Fatia do PostgREST que estas ações usam. Corpo vai por JSON; filtro vai por texto. */
function tabela() {
  const filtros: Array<(l: Record<string, unknown>) => boolean> = [];
  let mudanca: Record<string, unknown> | null = null;
  let apagar = false;
  const casa = () => e.linhas.filter((l) => filtros.every((f) => f(l)));
  const executar = () => {
    const alvo = casa();
    if (apagar) e.linhas = e.linhas.filter((l) => !alvo.includes(l));
    if (mudanca) for (const l of alvo) Object.assign(l, mudanca);
    return { data: alvo.map((l) => ({ ...l })), error: null };
  };
  const q = {
    select: () => q,
    limit: () => q,
    eq: (c: string, v: unknown) => (filtros.push((l) => l[c] === String(v)), q),
    is: (c: string, v: null) => (filtros.push((l) => (l[c] ?? null) === v), q),
    delete: () => ((apagar = true), q),
    update: (v: Record<string, unknown>) => ((mudanca = JSON.parse(JSON.stringify(v))), q),
    insert: async (rows: unknown[]) => {
      for (const r of JSON.parse(JSON.stringify(rows)) as Array<Record<string, unknown>>) {
        const h = r.code_hash;
        e.linhas.push({
          ...r,
          id: `l${e.linhas.length}`,
          used_at: null,
          code_hash: typeof h === "string" ? h : JSON.stringify(h),
        });
      }
      return { error: null };
    },
    maybeSingle: async () => ({ data: executar().data[0] ?? null, error: null }),
    then: (ok: (v: unknown) => unknown) => Promise.resolve(executar()).then(ok),
  };
  return q;
}

import { confirmMfaEnroll } from "@/app/actions/auth/confirmMfaEnroll";
import { enrollMfa } from "@/app/actions/auth/enrollMfa";
import { useRecoveryCode as usarCodigo } from "@/app/actions/auth/useRecoveryCode";
import { regenerateRecoveryCodes } from "@/app/actions/settings/regenerateRecoveryCodes";
import { hashRecoveryCode } from "@/lib/auth/recovery-codes";

beforeEach(() => {
  e.linhas = [];
  e.emDivida = false;
  e.temFator = true;
  e.limitado = false;
  e.erroAoApagarFator = null;
  e.fatoresApagados = [];
  e.destino = null;
  e.cabecalhos = {};
  e.contasAntes = 0;
});

async function gerar(): Promise<string[]> {
  const r = await regenerateRecoveryCodes();
  if (!r.ok) throw new Error(r.error);
  return r.recovery_codes;
}

describe("código de recuperação", () => {
  it("o hash é o literal hex do bytea, estável depois de passar por JSON", () => {
    const h = hashRecoveryCode("ABCD2345");
    expect(h).toMatch(/^\\x[0-9a-f]{64}$/);
    expect(JSON.parse(JSON.stringify({ h })).h).toBe(h);
  });

  it("código gerado pela tela abre a conta: queima a linha, apaga o fator e manda ao login", async () => {
    const [codigo] = await gerar();
    await expect(usarCodigo({ email: "Dono@x.test", code: codigo! })).rejects.toThrow("NEXT_REDIRECT");
    expect(e.destino).toBe("/login?recovery_used=1");
    expect(e.fatoresApagados).toEqual(["f1"]);
    expect((e.linhas as Linha[]).filter((l) => l.used_at !== null)).toHaveLength(1);
  });

  it("o mesmo código não vale duas vezes, e código errado não vale nenhuma", async () => {
    const [codigo] = await gerar();
    await expect(usarCodigo({ email: "dono@x.test", code: codigo! })).rejects.toThrow("NEXT_REDIRECT");
    expect(await usarCodigo({ email: "dono@x.test", code: codigo! })).toEqual({ ok: false, error: "invalid_or_used" });
    expect(await usarCodigo({ email: "dono@x.test", code: "ZZZZ9999" })).toEqual({ ok: false, error: "invalid_or_used" });
  });

  it("acha a conta além da primeira página e grava o IP só quando cabe na coluna inet", async () => {
    const [a, b] = await gerar();
    e.contasAntes = 450;
    e.cabecalhos = { "x-forwarded-for": "203.0.113.7" };
    await expect(usarCodigo({ email: "dono@x.test", code: a! })).rejects.toThrow("NEXT_REDIRECT");
    e.cabecalhos = { "x-forwarded-for": "203.0.113.7:5678" };
    await expect(usarCodigo({ email: "dono@x.test", code: b! })).rejects.toThrow("NEXT_REDIRECT");
    const ips = e.linhas.filter((l) => l.used_at !== null).map((l) => l.used_ip);
    expect(ips[0]).toBe("203.0.113.7");
    expect(ips[1]).not.toBe("203.0.113.7:5678");
  });

  it("duas tentativas ao mesmo tempo com o mesmo código: só uma passa", async () => {
    const [codigo] = await gerar();
    const r = await Promise.allSettled([
      usarCodigo({ email: "dono@x.test", code: codigo! }),
      usarCodigo({ email: "dono@x.test", code: codigo! }),
    ]);
    expect(r.filter((x) => x.status === "rejected")).toHaveLength(1);
    expect(r.find((x) => x.status === "fulfilled")).toMatchObject({ value: { ok: false, error: "invalid_or_used" } });
  });

  it("quem já tem fator não confirmado na sessão não cadastra outro nem recebe códigos", async () => {
    e.emDivida = true;
    expect(await enrollMfa()).toEqual({ ok: false, error: "enroll_failed" });
    expect(await confirmMfaEnroll("123456", "f2")).toEqual({ ok: false, error: "challenge_failed" });
    expect(e.linhas).toHaveLength(0);
  });

  it("se o fator não puder ser apagado, avisa e devolve o código à pessoa", async () => {
    const [codigo] = await gerar();
    e.erroAoApagarFator = "gotrue fora";
    expect(await usarCodigo({ email: "dono@x.test", code: codigo! })).toEqual({ ok: false, error: "service_unavailable" });
    expect((e.linhas as Linha[]).every((l) => l.used_at === null)).toBe(true);
    e.erroAoApagarFator = null;
    await expect(usarCodigo({ email: "dono@x.test", code: codigo! })).rejects.toThrow("NEXT_REDIRECT");
  });

  it("acima do teto de tentativas nem consulta o código certo", async () => {
    const [codigo] = await gerar();
    e.limitado = true;
    expect(await usarCodigo({ email: "dono@x.test", code: codigo! })).toEqual({ ok: false, error: "rate_limited" });
    expect((e.linhas as Linha[]).every((l) => l.used_at === null)).toBe(true);
  });

  it("gerar códigos novos exige o segundo fator confirmado e não toca nos antigos", async () => {
    await gerar();
    const antes = JSON.stringify(e.linhas);
    e.emDivida = true;
    expect(await regenerateRecoveryCodes()).toEqual({ ok: false, error: "mfa_required" });
    expect(JSON.stringify(e.linhas)).toBe(antes);
  });
});
