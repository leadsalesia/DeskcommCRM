// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { avaliarUso, COOKIE_DE_USO, limiteSemUsoMs } from "@/lib/auth/uso-da-sessao";

/**
 * Sessão parada e segundo fator, medidos no `proxy.ts` de verdade: é ele que
 * toda página e toda rota não pública atravessam.
 */
const e = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  token: "",
  horas: "",
  saidas: 0,
}));

vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://supabase.exemplo",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-de-teste",
    NEXT_PUBLIC_APP_URL: "https://crm.exemplo",
    get SESSAO_OCIOSA_HORAS() {
      return e.horas;
    },
  },
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: e.user } }),
      getSession: async () => ({ data: { session: { access_token: e.token } } }),
      signOut: async () => {
        e.saidas++;
        return { error: null };
      },
    },
    rpc: async () => ({ data: true, error: null }),
  }),
}));

const HORA = 3_600_000;
const SESSAO = "11111111-2222-3333-4444-555555555555";
const jwt = (carga: object) => `h.${Buffer.from(JSON.stringify(carga)).toString("base64url")}.s`;
const TOTP = { factor_type: "totp", status: "verified" };

async function pedir(caminho: string, o: { html?: boolean; usoHa?: number; dono?: string } = {}) {
  const { proxy } = await import("@/proxy");
  const cookies = ["sb-deskcomm-auth.0=x", "sb-deskcomm-auth.1=y"];
  if (o.usoHa !== undefined) cookies.push(`${COOKIE_DE_USO}=${o.dono ?? SESSAO}.${Date.now() - o.usoHa}`);
  return proxy(
    new NextRequest(`https://crm.exemplo${caminho}`, {
      headers: { cookie: cookies.join("; "), accept: o.html ? "text/html,*/*" : "*/*" },
    }),
  );
}
const carimbo = (r: Awaited<ReturnType<typeof pedir>>) => r.cookies.get(COOKIE_DE_USO)?.value;

beforeEach(() => {
  e.user = { id: "u1", email: "ana@x.test", factors: [] };
  e.token = jwt({ session_id: SESSAO, aal: "aal1" });
  e.horas = "";
  e.saidas = 0;
});

describe("4 horas sem uso", () => {
  it("página: encerra a sessão, limpa os cookies e volta ao login com o motivo", async () => {
    const r = await pedir("/app/inbox?c=1", { html: true, usoHa: 4 * HORA });
    const destino = new URL(r.headers.get("location")!);
    expect(destino.pathname).toBe("/login");
    expect(destino.searchParams.get("motivo")).toBe("sem_uso");
    expect(destino.searchParams.get("next")).toBe("/app/inbox?c=1");
    expect(e.saidas).toBe(1);
    for (const nome of ["sb-deskcomm-auth.0", "sb-deskcomm-auth.1", COOKIE_DE_USO]) {
      expect(r.cookies.get(nome)?.value, nome).toBe("");
    }
  });

  it("API: 401 em JSON, mesmo que o pedido diga que a pessoa voltou", async () => {
    const r = await pedir("/api/v1/auth/uso?ativo=1", { usoHa: 4 * HORA });
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe("unauthenticated");
  });

  it("consulta que a tela faz sozinha NÃO conta como uso", async () => {
    const r = await pedir("/api/v1/auth/interface", { usoHa: 3 * HORA });
    expect(r.status).toBe(200);
    expect(carimbo(r)).toBeUndefined();
  });

  it("abrir uma página ou mexer na tela renova a contagem", async () => {
    for (const r of [
      await pedir("/app/inbox", { html: true, usoHa: 3 * HORA }),
      await pedir("/api/v1/auth/uso?ativo=1", { usoHa: 3 * HORA }),
    ]) {
      expect(r.status).toBe(200);
      expect(Date.now() - Number(carimbo(r)!.split(".")[1])).toBeLessThan(5_000);
    }
  });

  it("login novo no mesmo navegador não herda a parada do anterior", async () => {
    const r = await pedir("/app/inbox", { html: true, usoHa: 30 * HORA, dono: "outra-sessao" });
    expect(r.status).toBe(200);
    expect(carimbo(r)).toMatch(new RegExp(`^${SESSAO}\\.`));
    expect(e.saidas).toBe(0);
  });

  it("quem já estava dentro quando isto chegou não é derrubado", async () => {
    const r = await pedir("/app/inbox", { html: true });
    expect(r.status).toBe(200);
    expect(carimbo(r)).toBeTruthy();
    // A tela que já estava aberta só consulta sozinha: isso não começa a contagem.
    expect(carimbo(await pedir("/api/v1/auth/interface"))).toBeUndefined();
  });

  it("0 desliga; vazio e valor torto valem 4", async () => {
    expect(limiteSemUsoMs("0")).toBeNull();
    for (const v of [undefined, "", " ", "abc", "-3"]) expect(limiteSemUsoMs(v)).toBe(4 * HORA);
    expect(limiteSemUsoMs("8")).toBe(8 * HORA);
    e.horas = "0";
    expect((await pedir("/app/inbox", { html: true, usoHa: 90 * HORA })).status).toBe(200);
  });

  it("cookie ilegível ou no futuro recomeça a contagem, sem derrubar", () => {
    const base = { sessionId: "s", agora: 1_000, limiteMs: 10, usou: true };
    for (const cookie of ["", "lixo", "s.", "s.abc", "s.5000"]) {
      expect(avaliarUso({ ...base, cookie })).toEqual({ estado: "em_uso", carimbo: "s.1000" });
      expect(avaliarUso({ ...base, cookie, usou: false })).toEqual({ estado: "em_uso" });
    }
  });
});

describe("segundo fator", () => {
  it("quem tem o aplicativo ativo digita o código antes de ver tela ou dado", async () => {
    e.user = { ...e.user, factors: [TOTP] };
    const tela = await pedir("/app/contatos", { html: true });
    expect(new URL(tela.headers.get("location")!).pathname).toBe("/login/mfa");
    const api = await pedir("/api/v1/exemplo");
    expect(api.status).toBe(403);
    expect((await api.json()).error.code).toBe("mfa_required");
  });

  it("depois do código, passa; e quem não ativou nunca é parado", async () => {
    expect((await pedir("/app/contatos", { html: true })).status).toBe(200);
    e.user = { ...e.user, factors: [TOTP] };
    e.token = jwt({ session_id: SESSAO, aal: "aal2" });
    expect((await pedir("/app/contatos", { html: true })).status).toBe(200);
  });

  it("cadastro pela metade não tranca ninguém", async () => {
    e.user = { ...e.user, factors: [{ factor_type: "totp", status: "unverified" }] };
    expect((await pedir("/app/contatos", { html: true })).status).toBe(200);
  });

  it("a própria tela do código continua alcançável", async () => {
    e.user = { ...e.user, factors: [TOTP] };
    expect((await pedir("/login/mfa", { html: true })).status).toBe(200);
  });
});
