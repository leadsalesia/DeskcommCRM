// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Apagar os cookies do navegador não devolve tentativas a quem adivinha o código. */
const e = vi.hoisted(() => ({ usuario: "u1", certo: "123456", conferidos: 0 }));

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (para: string) => {
    throw new Error(`REDIRECT ${para}`);
  },
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: e.usuario } } }),
      mfa: {
        listFactors: async () => ({ data: { totp: [{ id: "f1", status: "verified" }] } }),
        challenge: async () => ({ data: { id: "c1" }, error: null }),
        verify: async ({ code }: { code: string }) => {
          e.conferidos++;
          return { error: code === e.certo ? null : { message: "invalid" } };
        },
      },
    },
  }),
}));

beforeEach(() => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.useFakeTimers({ now: new Date("2026-12-29T12:00:00Z"), toFake: ["Date"] });
  e.conferidos = 0;
});

describe("código do autenticador", () => {
  it("cinco erros travam a conta até o fim da janela, e o certo também espera", async () => {
    const { verifyMfa } = await import("@/app/actions/auth/verifyMfa");
    for (let i = 0; i < 4; i++) {
      expect(await verifyMfa("000000")).toEqual({ ok: false, error: "mfa_invalid" });
    }
    expect(await verifyMfa("000000")).toEqual({ ok: false, error: "mfa_locked", retry_in_seconds: 300 });
    expect(await verifyMfa(e.certo)).toMatchObject({ error: "mfa_locked" });
    expect(e.conferidos).toBe(5);

    e.usuario = "u2";
    await expect(verifyMfa(e.certo)).rejects.toThrow("REDIRECT /app");

    e.usuario = "u1";
    vi.setSystemTime(new Date("2026-12-29T12:05:01Z"));
    await expect(verifyMfa(e.certo)).rejects.toThrow("REDIRECT /app");
  });
});
