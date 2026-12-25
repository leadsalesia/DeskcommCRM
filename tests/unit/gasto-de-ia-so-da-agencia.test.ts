/**
 * PC-104 — com a chave ligada, só o administrador da INSTALAÇÃO gasta IA fora do
 * atendimento nesta empresa: nem a equipe pela tela, nem uma chave de API.
 *
 * Mede o efeito que importa (o modelo NÃO foi chamado), a exceção do
 * administrador da instalação, o comportamento de antes com a chave desligada e
 * que a trava só se liga por quem paga. A IA que atende não passa por aqui: ela
 * monta as ferramentas no processo, e a última cerca vigia isso.
 */
import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { ROLE_RANK, type AuthUser, type Role } from "@/lib/auth/types";

const ORG = "11111111-1111-4111-8111-111111111111";
const AGENTE = "33333333-3333-4333-8333-333333333333";
const VERSAO = "44444444-4444-4444-8444-444444444444";

const estado = vi.hoisted(() => ({
  settings: {} as Record<string, unknown> | null,
  erroNaLeitura: false,
  gravado: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/mcp/audit", () => ({ auditMcpToolCall: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("@/lib/mcp/auth", async (original) => ({
  ...(await original<object>()),
  validateBearerToken: vi.fn(async () => ({
    organizationId: ORG,
    role: "admin",
    // Uma chave que se declara agente de IA continua sendo chave de fora.
    actor: { type: "ai_agent", id: "tok", role: "admin" },
    apiTokenId: "tok",
    scopes: ["mcp:read", "mcp:write", "config:write", "role:admin", "actor:ai_agent"],
  })),
}));
vi.mock("@/lib/mcp/rate-limit", async (original) => ({
  ...(await original<object>()),
  verificarTetoMcp: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, count: 1, limit: 60 })),
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/agent-engine/agent/request-deps", () => ({ requestTurnDeps: () => ({}) }));
const modelo = vi.hoisted(() => ({ testar: vi.fn() }));
vi.mock("@/lib/agent-engine/agent/sandbox", () => ({ testAgentVersion: modelo.testar }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      let patch: Record<string, unknown> | null = null;
      const linha = async () => {
        if (tabela === "organizations") {
          return estado.erroNaLeitura
            ? { data: null, error: { message: "falhou" } }
            : { data: { settings: estado.settings }, error: null };
        }
        return { data: { id: VERSAO, channel_session_id: null }, error: null };
      };
      const q = {
        select: () => q,
        insert: () => q,
        update: (p: Record<string, unknown>) => ((patch = p), q),
        eq: () => q,
        maybeSingle: linha,
        single: linha,
        then: (ok: (r: { error: null }) => unknown) => {
          if (tabela === "organizations" && patch) estado.gravado = patch;
          return Promise.resolve({ error: null }).then(ok);
        },
      };
      return q;
    },
  }),
}));

const { POST: testarAgente } = await import("@/app/api/v1/ai/agents/[id]/versions/[vid]/test/route");
const rotaDaChave = await import("@/app/api/v1/settings/gasto-fora-do-atendimento/route");
const { gastoSoDaAgenciaLigado, recusaDeGastoForaDoAtendimento } = await import(
  "@/lib/ai/gasto-fora-do-atendimento/servidor"
);
const { configGastoSoDaAgencia } = await import("@/lib/ai/gasto-fora-do-atendimento/config");
const { createMcpServer } = await import("@/lib/mcp/server");

function sessao(role: Role, dono: boolean, support?: AuthUser["support"]) {
  const user = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "a@example.com",
    full_name: null,
    avatar_url: null,
    is_platform_admin: dono,
    platform_admin_scope: dono ? "full" : null,
    idioma: "pt-BR",
    organizations: [{ organization_id: ORG, organization_name: "Org", role }],
    ...(support ? { support } : {}),
  } as AuthUser;
  vi.mocked(requireRole).mockImplementation(async (min: Role) =>
    dono || ROLE_RANK[role] >= ROLE_RANK[min]
      ? { ok: true, user, org: { orgId: ORG, name: "Org", role } }
      : { ok: false, response: fail("forbidden_role", `Requer role >= ${min}.`, 403, {}) },
  );
}

const pedirTeste = (chave = false) =>
  testarAgente(
    new NextRequest(`http://x/api/v1/ai/agents/${AGENTE}/versions/${VERSAO}/test`, {
      method: "POST",
      headers: chave ? { authorization: "Bearer dsk_x" } : {},
      body: JSON.stringify({ sample_message: "oi" }),
    }),
    { params: Promise.resolve({ id: AGENTE, vid: VERSAO }) },
  );

const gravarChave = (corpo: unknown) =>
  rotaDaChave.PATCH(
    new NextRequest("http://x/api/v1/settings/gasto-fora-do-atendimento", {
      method: "PATCH",
      body: JSON.stringify(corpo),
    }),
  );

const LIGADA = { routing: { mode: "round_robin" }, gasto_de_ia_so_da_agencia: { ligado: true } };

beforeEach(() => {
  estado.settings = {};
  estado.erroNaLeitura = false;
  estado.gravado = null;
  modelo.testar.mockReset().mockResolvedValue({ candidates: [{ body: "olá" }], impediments: [], midia: [], proposals: [] });
  vi.mocked(audit).mockClear();
});

describe("a chave", () => {
  it("nasce desligada; ausente, inválida ou estranha continua desligada", () => {
    for (const s of [null, undefined, {}, { gasto_de_ia_so_da_agencia: true }, { gasto_de_ia_so_da_agencia: { ligado: "sim" } }]) {
      expect(configGastoSoDaAgencia(s)).toEqual({ ligado: false });
    }
    expect(configGastoSoDaAgencia(LIGADA)).toEqual({ ligado: true });
  });

  it("leitura que falha fecha: o crédito fica guardado", async () => {
    estado.erroNaLeitura = true;
    expect(await gastoSoDaAgenciaLigado(ORG)).toBe(true);
  });

  it("só o administrador da instalação grava, sem apagar o resto do settings", async () => {
    estado.settings = { routing: { mode: "round_robin" } };
    sessao("admin", false);
    expect((await gravarChave({ ligado: true })).status).toBe(403);
    expect(estado.gravado).toBeNull();

    sessao("admin", true);
    expect((await gravarChave({ ligado: true, outra: 1 })).status).toBe(422);
    expect((await gravarChave({ ligado: true })).status).toBe(200);
    expect(estado.gravado).toEqual({ settings: LIGADA });
    expect(vi.mocked(audit)).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "settings.gasto_de_ia_so_da_agencia_atualizado",
        metadata: { de: false, para: true },
      }),
    );
  });

  it("leitura que falha não grava nada", async () => {
    estado.erroNaLeitura = true;
    sessao("admin", true);
    expect((await gravarChave({ ligado: true })).status).toBe(500);
    expect(estado.gravado).toBeNull();
  });
});

describe("testar o agente", () => {
  it("ligada: nem o administrador da empresa nem a chave de API chamam o modelo", async () => {
    estado.settings = LIGADA;
    sessao("admin", false);
    const pelaTela = await pedirTeste();
    expect(pelaTela.status).toBe(403);
    expect((await pelaTela.json()).error.message).toContain("O atendimento aos clientes segue normal");
    expect((await pedirTeste(true)).status).toBe(403);
    expect(modelo.testar).not.toHaveBeenCalled();
  });

  it("ligada: o administrador da instalação testa", async () => {
    estado.settings = LIGADA;
    sessao("admin", true);
    expect((await pedirTeste()).status).toBe(200);
    expect(modelo.testar).toHaveBeenCalledOnce();
  });

  it("desligada: tudo como antes, pela tela e por chave (controle)", async () => {
    sessao("admin", false);
    expect((await pedirTeste()).status).toBe(200);
    expect((await pedirTeste(true)).status).toBe(200);
    expect(modelo.testar).toHaveBeenCalledTimes(2);
  });
});

describe("a conexão de fora (/api/mcp)", () => {
  async function ferramentas(ligado: boolean) {
    const server = createMcpServer(
      {
        organizationId: ORG,
        role: "admin",
        actor: { type: "api_token", id: "tok", role: "admin" },
        apiTokenId: "tok",
        scopes: ["mcp:read"],
      },
      "req-1",
      [],
      [],
      undefined,
      ligado,
    );
    const [cliente, servidor] = InMemoryTransport.createLinkedPair();
    await server.connect(servidor);
    const client = new Client({ name: "teste", version: "0.0.0" });
    await client.connect(cliente);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name);
  }

  it("ligada, a busca no acervo some e as outras ferramentas ficam", async () => {
    const antes = await ferramentas(false);
    const depois = await ferramentas(true);
    expect(antes).toContain("crm_search_knowledge");
    expect(depois).toEqual(antes.filter((n) => n !== "crm_search_knowledge"));
    expect(depois).toContain("crm_list_conversations");
  });
});

describe("a guarda", () => {
  it("administrador da instalação nem lê o banco; os demais dependem da chave", async () => {
    const p = { organizationId: ORG, requestId: "r", t: (s: string) => s };
    estado.erroNaLeitura = true;
    expect(await recusaDeGastoForaDoAtendimento({ ...p, adminDaInstalacao: true })).toBeNull();
    estado.erroNaLeitura = false;
    expect(await recusaDeGastoForaDoAtendimento({ ...p, adminDaInstalacao: false })).toBeNull();
    estado.settings = LIGADA;
    expect((await recusaDeGastoForaDoAtendimento({ ...p, adminDaInstalacao: false }))?.status).toBe(403);
  });

  // Cada rota que gasta IA sem cliente do outro lado, com a chamada que gasta:
  // a guarda tem de vir ANTES dela no handler.
  const ROTAS: ReadonlyArray<readonly [string, string]> = [
    ["app/api/v1/ai/agents/[id]/versions/[vid]/test/route.ts", "await testAgentVersion("],
    ["app/api/v1/ai/routers/[id]/test/route.ts", "consultarJevNoRoteador(pool"],
    ["app/api/v1/ai/knowledge/busca/route.ts", "await buscarConhecimento("],
    ["app/api/v1/ai/cases/[id]/chat/route.ts", "await responderSobreOCaso("],
    ["app/api/v1/conversations/[id]/draft-reply/route.ts", "await generateReplyDraft("],
    ["app/api/v1/proposals/[id]/assistant/route.ts", "await gerarMudancas("],
    ["app/api/v1/proposals/[id]/preencher-com-conversa/route.ts", "await sugerirValoresDaConversa("],
    ["app/api/v1/settings/proposal-templates/importar/route.ts", "await gerarModeloDoTexto("],
    ["app/api/v1/prospecting/agents/chat/route.ts", "await chatAboutAgent("],
  ];
  it.each(ROTAS)("%s passa pela guarda antes de gastar", (arquivo, gasto) => {
    const handler = readFileSync(arquivo, "utf8").split("export async function POST(")[1] ?? "";
    const guarda = handler.indexOf("await recusaDeGastoForaDoAtendimento({");
    const chamada = handler.indexOf(gasto);
    expect(guarda).toBeGreaterThan(-1);
    expect(chamada).toBeGreaterThan(guarda);
  });

  it("o turno do agente não lê esta chave: o atendimento nunca para por ela", () => {
    for (const arquivo of ["lib/ai/runtime/tools.ts", "lib/agent-engine/edge/crm/mcp-tools.ts", "lib/agent-engine/edge/llm/run-model-call.ts"]) {
      expect(readFileSync(arquivo, "utf8")).not.toMatch(/gasto-fora-do-atendimento|gasto_de_ia_so_da_agencia/);
    }
  });
});
