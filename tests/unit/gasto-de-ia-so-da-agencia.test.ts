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
  inserido: null as Record<string, unknown> | null,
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
vi.mock("@/lib/instalacao/modulos", async (original) => ({
  ...(await original<object>()),
  modulosLigados: vi.fn(async () => []),
}));
vi.mock("@/lib/organizacao/capacidades", async (original) => ({
  ...(await original<object>()),
  capacidadesDaOrganizacao: vi.fn(async () => []),
}));
vi.mock("@/lib/channels/importacao-de-historico", () => ({
  conexaoParaImportar: vi.fn(async () => ({ existe: true, disponivel: true })),
}));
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
        insert: (linhaNova: Record<string, unknown>) => ((estado.inserido = linhaNova), q),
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
const { podeGastarForaDoAtendimento } = await import("@/lib/ai/gasto-fora-do-atendimento/permissao");
const { PONTOS_DE_IA } = await import("@/lib/ai/pontos/registro");
const { createMcpServer } = await import("@/lib/mcp/server");
const { POST: conectorDeFora } = await import("@/app/api/mcp/route");
const { POST: importarHistorico } = await import("@/app/api/v1/channel-sessions/[id]/importar-historico/route");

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

const acompanhamento = (modo: "full" | "support_readonly", status: "active" | "expired" = "active"): AuthUser["support"] => ({
  id: "55555555-5555-4555-8555-555555555555",
  organization_id: ORG,
  actor_user_id: "22222222-2222-4222-8222-222222222222",
  auth_session_id: "66666666-6666-4666-8666-666666666666",
  previous_organization_id: null,
  expires_at: "2099-01-01T00:00:00.000Z",
  name: "Org",
  locale: "pt-BR",
  access_mode: modo,
  status,
});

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
  estado.inserido = null;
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

  it("ligada: em acompanhamento com acesso total ele também testa; somente leitura, não", async () => {
    estado.settings = LIGADA;
    sessao("admin", true, acompanhamento("full"));
    expect((await pedirTeste()).status).toBe(200);
    expect(modelo.testar).toHaveBeenCalledOnce();
    sessao("admin", true, acompanhamento("support_readonly"));
    expect((await pedirTeste()).status).toBe(403);
    expect(modelo.testar).toHaveBeenCalledOnce();
  });

  it("a recusa fica na auditoria, com quem pediu", async () => {
    estado.settings = LIGADA;
    sessao("admin", false);
    await pedirTeste();
    expect(vi.mocked(audit)).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "authz.denied",
        organizationId: ORG,
        actorUserId: "22222222-2222-4222-8222-222222222222",
        metadata: { reason: "gasto_de_ia_so_da_agencia" },
      }),
    );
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

describe("a conexão de fora, pela rota de verdade", () => {
  const listar = async () => {
    const res = await conectorDeFora(
      new NextRequest("http://x/api/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer dsk_x",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(res.status).toBe(200);
    return res.text();
  };

  it("a rota lê a chave da empresa do token: ligada, a busca no acervo some, mesmo para quem se declara agente de IA", async () => {
    expect(await listar()).toContain('"crm_search_knowledge"');
    estado.settings = LIGADA;
    const depois = await listar();
    expect(depois).not.toContain('"crm_search_knowledge"');
    expect(depois).toContain('"crm_list_conversations"');
  });
});

describe("importar o histórico de um WhatsApp", () => {
  const importar = () =>
    importarHistorico(
      new NextRequest(`http://x/api/v1/channel-sessions/${AGENTE}/importar-historico`, {
        method: "POST",
        body: JSON.stringify({ pipeline_id: AGENTE, stage_id: VERSAO, triagem: true }),
      }),
      { params: Promise.resolve({ id: AGENTE }) },
    );

  it("ligada: os contatos entram sem a separação por IA; quem administra a instalação pode pedi-la", async () => {
    sessao("admin", false);
    expect((await importar()).status).toBe(201);
    expect(estado.inserido).toMatchObject({ triagem_ligada: true });

    estado.settings = LIGADA;
    expect((await importar()).status).toBe(201);
    expect(estado.inserido).toMatchObject({ triagem_ligada: false });

    sessao("admin", true);
    expect((await importar()).status).toBe(201);
    expect(estado.inserido).toMatchObject({ triagem_ligada: true });
  });
});

describe("quem gasta", () => {
  it("só o administrador da instalação com escrita, dentro ou fora de acompanhamento com acesso total", () => {
    const dono = { is_platform_admin: true, platform_admin_scope: "full" };
    expect(podeGastarForaDoAtendimento(dono)).toBe(true);
    expect(podeGastarForaDoAtendimento({ ...dono, support: acompanhamento("full") })).toBe(true);
    expect(podeGastarForaDoAtendimento({ ...dono, support: acompanhamento("support_readonly") })).toBe(false);
    expect(podeGastarForaDoAtendimento({ ...dono, support: acompanhamento("full", "expired") })).toBe(false);
    expect(podeGastarForaDoAtendimento({ is_platform_admin: true, platform_admin_scope: "support_readonly" })).toBe(false);
    expect(podeGastarForaDoAtendimento({ is_platform_admin: false, platform_admin_scope: null })).toBe(false);
  });

  it("ligar e desligar a chave não acontece de dentro de um acompanhamento", async () => {
    sessao("admin", true, acompanhamento("full"));
    expect((await gravarChave({ ligado: true })).status).toBe(403);
    expect(estado.gravado).toBeNull();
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
    // Preparar o acervo (embedding): o gasto sai do evento que a rota emite.
    ["app/api/v1/ai/knowledge/sources/route.ts", '"knowledge_source.'],
    ["app/api/v1/ai/knowledge/sources/upload/route.ts", '"knowledge_source.'],
    ["app/api/v1/ai/knowledge/sources/[id]/route.ts", '"knowledge_source.updated"'],
    ["app/api/v1/ai/knowledge/sources/[id]/reindex/route.ts", '"knowledge_source.updated"'],
    ["app/api/v1/ai/knowledge/reindex-all/route.ts", "await enfileirarTodosOsMateriais("],
    ["app/api/v1/ai/knowledge/provedor/route.ts", "await enfileirarTodosOsMateriais("],
    ["app/api/v1/conversations/[id]/usable-for-rag/route.ts", ".update("],
  ];
  it.each(ROTAS)("%s passa pela guarda antes de gastar", (arquivo, gasto) => {
    const metodo = arquivo.endsWith("sources/[id]/route.ts") ? "PATCH" : arquivo.endsWith("provedor/route.ts") ? "PUT" : "POST";
    const handler = readFileSync(arquivo, "utf8").split(`export async function ${metodo}(`)[1] ?? "";
    const guarda = handler.indexOf("await recusaDeGastoForaDoAtendimento({");
    const chamada = handler.indexOf(gasto);
    expect(guarda).toBeGreaterThan(-1);
    expect(chamada).toBeGreaterThan(guarda);
    expect(handler.slice(guarda, chamada)).toMatch(/if \(recusa\) return recusa;/);
  });

  it.each([
    ["app/api/v1/system/instalacao/route.ts", "await provarSaldo("],
    ["app/actions/onboarding/montarQuadro.ts", "await sugerirFunil("],
    ["app/api/v1/dados/qualidade/atualizar/route.ts", "await rodadaManualDoLeitor("],
  ])("%s consulta a chave antes de gastar", (arquivo, gasto) => {
    const fonte = readFileSync(arquivo, "utf8");
    const chave = fonte.indexOf("await gastoSoDaAgenciaLigado(");
    expect(chave).toBeGreaterThan(-1);
    expect(fonte.indexOf(gasto)).toBeGreaterThan(chave);
  });

  // A recusa grava auditoria: chave de API em laço tem de bater no teto antes.
  it.each(["app/api/v1/ai/agents/[id]/versions/[vid]/test/route.ts", "app/api/v1/ai/routers/[id]/test/route.ts"])(
    "%s: o teto de escrita vem antes da recusa auditada",
    (arquivo) => {
      const fonte = readFileSync(arquivo, "utf8");
      expect(fonte.indexOf("await recusaDeGastoForaDoAtendimento({")).toBeGreaterThan(
        fonte.indexOf("await tetoDeEscritaDoToken("),
      );
    },
  );

  // Ponto de IA novo nasce sem classificação e reprova aqui: quem o cria diz se
  // ele atende o cliente ou se é gasto por clique, que precisa da guarda.
  it("todo ponto de IA está classificado", () => {
    const POR_CLIQUE = [
      "agent_preview",
      "teste_de_agente",
      "prospecting_agent_setup_chat",
      "draft_suggestion",
      "proposal_assistant",
      "proposal_fill_from_conversation",
      "proposal_template_import",
      "case_chat",
      "embedding_indexar",
      "triagem_de_historico",
    ];
    // Ninguém chama hoje; quem puser num botão, põe a guarda junto.
    const SEM_CHAMADOR = ["connection_test"];
    // Também rodam no atendimento ou no cron; o caminho por clique tem a guarda.
    const NOS_DOIS = ["embedding_consultar", "leitor_da_conversa", "intent_router"];
    const SO_DE_QUEM_ADMINISTRA_A_INSTALACAO = ["juiz_da_bateria", "voz_audio_pronto"];
    // PC-107: tem franquia própria por empresa; o dono liga e escolhe o tamanho.
    const COM_LIMITE_PROPRIO = ["assistente_interno"];
    const ATENDIMENTO_OU_ROTINA = [
      "agent_turn",
      "agent_turn_padrao",
      "operator_turn",
      "automation_ai_message",
      "bot_respond",
      "leitura_do_padrao",
      "stage_classifier",
      "grupo_suporte",
      "sentiment_classify",
      "followup_classify",
      "conferir_fim_da_conversa",
      "followup_decide_timing",
      "flow_validate",
      "conversion_value_from_conversation",
      "jailbreak_detect",
      "promise_semantic",
      "afirmacao_de_fato",
      "conferencia_de_fonte",
      "resumo_do_card",
      "compaction",
      "flush",
      "checkpoint",
      "transcricao_de_audio",
      "visao_de_imagem",
      "flywheel_judge",
      "flywheel_distiller",
      "agencia_agenda_dos_grupos",
      "contagem_de_tokens",
    ];
    const classificados = [
      ...POR_CLIQUE,
      ...SEM_CHAMADOR,
      ...NOS_DOIS,
      ...SO_DE_QUEM_ADMINISTRA_A_INSTALACAO,
      ...COM_LIMITE_PROPRIO,
      ...ATENDIMENTO_OU_ROTINA,
    ].sort();
    expect(classificados).toEqual(PONTOS_DE_IA.map((p) => p.id).sort());
  });

  it("o turno do agente não lê esta chave: o atendimento nunca para por ela", () => {
    for (const arquivo of ["lib/ai/runtime/tools.ts", "lib/agent-engine/edge/crm/mcp-tools.ts", "lib/agent-engine/edge/llm/run-model-call.ts"]) {
      expect(readFileSync(arquivo, "utf8")).not.toMatch(/gasto-fora-do-atendimento|gasto_de_ia_so_da_agencia/);
    }
  });
});
