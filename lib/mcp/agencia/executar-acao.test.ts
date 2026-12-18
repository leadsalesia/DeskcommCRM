/**
 * PC-087 · `crm_executar_acao`: a fronteira do caminho e o ciclo da sessão
 * (abre acompanhamento → chama a rota → fecha e encerra, sempre).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  env: { NEXT_PUBLIC_SUPABASE_URL: "http://sb", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVER_URL: "" },
}));

const { executarAcao, motivoDaRecusa, sessionIdDoJwt, TTL_DO_ACOMPANHAMENTO_S, CHAVE_DO_USUARIO_DA_AGENCIA } =
  await import("./executar-acao");

const ORG = "11111111-1111-4111-8111-111111111111";
const USUARIO = "22222222-2222-4222-8222-222222222222";
const SESSAO = "33333333-3333-4333-8333-333333333333";

describe("motivoDaRecusa — o que nunca passa pelo conector", () => {
  it.each([
    "/api/v1/automation-rules",
    "/api/v1/pipelines/abc/stages",
    "/api/v1/message-templates?limit=10",
    "/api/v1/ai/agents/abc",
    "/api/v1/administrador-falso",
    "/api/v1/leads?search=Jo%C3%A3o%20Silva",
  ])("aceita %s", (c) => expect(motivoDaRecusa(c)).toBeNull());

  it.each([
    "/api/v1/admin/tenants",
    "/api/v1/admin",
    "/api/v1/auth/logout",
    "/api/v1/cron/scheduled-messages",
    "/api/v1/system/update",
    "/api/v1/mcp/tools",
    "/api/v1/settings/api-tokens",
    "/api/v1/settings/api-tokens/abc",
    "/api/v2/leads",
    "/app/inbox",
    "api/v1/leads",
    "/api/v1/leads/../admin/tenants",
    "/api/v1/leads/%2e%2e/admin",
    "/api/v1//admin/tenants",
    "http://outro/api/v1/leads",
    // Revisão do PC-087 (A): o roteador decodifica depois do filtro.
    "/api/v1/%61dmin/tenants",
    "/api/v1/settings/%61pi-tokens",
    "/api/v1/ADMIN/tenants",
    "/api/v1/Leads",
    "/api/v1/webhooks/meta",
    "/api/v1/integrations/nuvemshop/callback",
    "/api/v1/cobranca/assinatura",
    "/api/v1/tenants/provision",
  ])("recusa %s", (c) => expect(motivoDaRecusa(c)).not.toBeNull());
});

describe("sessionIdDoJwt", () => {
  it("lê o session_id da carga", () => {
    const carga = Buffer.from(JSON.stringify({ session_id: SESSAO })).toString("base64url");
    expect(sessionIdDoJwt(`x.${carga}.y`)).toBe(SESSAO);
  });
  it("token quebrado = null", () => expect(sessionIdDoJwt("lixo")).toBeNull());
});

function adminFalso(opcoes: {
  usuario?: string | null;
  scope?: string | null;
  inicioFalha?: boolean;
  email?: string;
}) {
  const rpc = vi.fn(async (nome: string) => {
    if (nome === "fn_start_support" && opcoes.inicioFalha) return { data: null, error: { message: "x" } };
    return { data: "ok", error: null };
  });
  const signOut = vi.fn(async () => ({ error: null }));
  const admin = {
    from(tabela: string) {
      const q = {
        select: () => q,
        eq: () => q,
        is: () => q,
        maybeSingle: async () => {
          if (tabela === "platform_config") return { data: opcoes.usuario ? { valor: opcoes.usuario } : null };
          if (tabela === "platform_admins") return { data: opcoes.scope ? { scope: opcoes.scope, revoked_at: null } : null };
          return { data: null };
        },
      };
      return q;
    },
    rpc,
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { email: opcoes.email ?? "claude@agencia-claude.invalid" } }, error: null }),
        signOut,
      },
    },
  };
  return { admin, rpc, signOut };
}

function deps(admin: unknown, fetchFalso: typeof fetch, selo: string | null = "selo-hex") {
  return {
    admin: admin as never,
    fetch: fetchFalso,
    base: "http://127.0.0.1:3000",
    selo: async () => selo,
    abrirSessao: vi.fn(async () => ({ cookie: "sb-deskcomm-auth=abc", sessionId: SESSAO, accessToken: "tok" })),
  };
}

describe("executarAcao", () => {
  it("abre o acompanhamento de 5 min, chama a rota com cookie e org, fecha e encerra a sessão", async () => {
    const { admin, rpc, signOut } = adminFalso({ usuario: USUARIO, scope: "full" });
    const fetchFalso = vi.fn(async () => new Response(JSON.stringify({ data: { id: "r1" } }), { status: 201 }));
    const r = await executarAcao(
      { organizationId: ORG, metodo: "POST", caminho: "/api/v1/automation-rules", corpo: { nome: "x" } },
      deps(admin, fetchFalso as unknown as typeof fetch),
    );
    expect(r).toEqual({ status: 201, resposta: { data: { id: "r1" } }, cortada: false });
    expect(rpc).toHaveBeenCalledWith("fn_start_support", {
      p_actor: USUARIO,
      p_session: SESSAO,
      p_org: ORG,
      p_previous: null,
      p_mode: "full",
      p_ttl: TTL_DO_ACOMPANHAMENTO_S,
    });
    const [url, init] = fetchFalso.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:3000/api/v1/automation-rules");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).cookie).toBe("sb-deskcomm-auth=abc");
    expect((init.headers as Record<string, string>)["X-Org-Da-Aba"]).toBe(ORG);
    expect((init.headers as Record<string, string>)["x-agencia-claude-selo"]).toBe("selo-hex");
    expect(init.signal).toBeDefined();
    expect(init.body).toBe(JSON.stringify({ nome: "x" }));
    expect(rpc).toHaveBeenCalledWith("fn_end_support", { p_actor: USUARIO, p_session: SESSAO });
    expect(signOut).toHaveBeenCalledWith("tok", "local");
  });

  it("erro da rota volta como status, e mesmo assim fecha tudo", async () => {
    const { admin, rpc, signOut } = adminFalso({ usuario: USUARIO, scope: "full" });
    const fetchFalso = vi.fn(async () => new Response("{\"error\":{\"code\":\"forbidden\"}}", { status: 403 }));
    const r = await executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, deps(admin, fetchFalso as never));
    expect(r.status).toBe(403);
    expect((fetchFalso.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBeUndefined();
    expect(rpc).toHaveBeenCalledWith("fn_end_support", expect.anything());
    expect(signOut).toHaveBeenCalled();
  });

  it("falha de rede fecha o acompanhamento e encerra a sessão", async () => {
    const { admin, rpc, signOut } = adminFalso({ usuario: USUARIO, scope: "full" });
    const fetchFalso = vi.fn(async () => {
      throw new Error("rede");
    });
    await expect(
      executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, deps(admin, fetchFalso as never)),
    ).rejects.toThrow("rede");
    expect(rpc).toHaveBeenCalledWith("fn_end_support", expect.anything());
    expect(signOut).toHaveBeenCalled();
  });

  it("caminho recusado não abre sessão nenhuma", async () => {
    const { admin, rpc } = adminFalso({ usuario: USUARIO, scope: "full" });
    const d = deps(admin, vi.fn() as never);
    await expect(
      executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/admin/tenants" }, d),
    ).rejects.toThrow();
    expect(d.abrirSessao).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["sem usuário configurado", { usuario: null, scope: "full" }],
    ["usuário sem grant de plataforma", { usuario: USUARIO, scope: null }],
    ["grant só de leitura", { usuario: USUARIO, scope: "support_readonly" }],
  ])("recusa %s", async (_n, opcoes) => {
    const { admin } = adminFalso(opcoes);
    const d = deps(admin, vi.fn() as never);
    await expect(executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, d)).rejects.toThrow();
    expect(d.abrirSessao).not.toHaveBeenCalled();
  });

  it("usuário com e-mail de caixa real é recusado (só domínio .invalid)", async () => {
    const { admin } = adminFalso({ usuario: USUARIO, scope: "full", email: "claude@gmail.com" });
    const d = deps(admin, vi.fn() as never);
    await expect(executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, d)).rejects.toThrow(".invalid");
    expect(d.abrirSessao).not.toHaveBeenCalled();
  });

  it("sem segredo interno (sem selo) não abre sessão", async () => {
    const { admin } = adminFalso({ usuario: USUARIO, scope: "full" });
    const d = deps(admin, vi.fn() as never, null);
    await expect(executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, d)).rejects.toThrow();
    expect(d.abrirSessao).not.toHaveBeenCalled();
  });

  it("acompanhamento recusado não chama a rota e encerra a sessão", async () => {
    const { admin, rpc, signOut } = adminFalso({ usuario: USUARIO, scope: "full", inicioFalha: true });
    const fetchFalso = vi.fn();
    await expect(
      executarAcao({ organizationId: ORG, metodo: "GET", caminho: "/api/v1/leads" }, deps(admin, fetchFalso as never)),
    ).rejects.toThrow();
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalledWith("fn_end_support", expect.anything());
    expect(signOut).toHaveBeenCalled();
  });

  it("a chave de configuração tem o formato que a CHECK de platform_config aceita", () => {
    expect(CHAVE_DO_USUARIO_DA_AGENCIA).toMatch(/^[A-Z][A-Z0-9_]{2,63}$/);
  });
});
