/**
 * PC-069 — as portas do ajuste da IA pela conversa:
 * `/api/v1/ai/ajustes`, `/api/v1/ai/ajustes/:id` e
 * `/api/v1/settings/ajuste-pela-conversa`.
 *
 * Prova o que as rotas fazem com o banco, num banco em memória: a chave nasce
 * desligada e fecha tudo; só quem pode ajusta; a mensagem tem de ser da empresa
 * da sessão e escrita pela IA; o texto é limpo antes de gravar; o teto vale na
 * criação e ao religar; nada de outra empresa é lido ou escrito; salvar não
 * chama IA. A guarda de suporte é cobrada por
 * `tests/unit/suporte-cobertura-de-efeitos.test.ts`.
 */
import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { audit } from "@/lib/audit";
import { fail } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { ROLE_RANK, type AuthUser, type Role } from "@/lib/auth/types";
import { TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } from "@/lib/ai/ajustes-pela-conversa/vocabulario";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/users/nome-do-atendente", () => ({
  nomesDosAtendentes: vi.fn(async (ids: string[]) => new Map(ids.filter(Boolean).map((id) => [id, "Quem Ajustou"]))),
}));

const ORG = "11111111-1111-4111-8111-111111111111";
const VIZINHA = "99999999-9999-4999-8999-999999999999";
const USUARIO = "22222222-2222-4222-8222-222222222222";
const AGENTE = "33333333-3333-4333-8333-333333333333";
const OUTRO_AGENTE = "33333333-3333-4333-8333-333333333334";
const AGENTE_DA_VIZINHA = "33333333-3333-4333-8333-333333333399";
const CONVERSA = "44444444-4444-4444-8444-444444444444";
const MSG_DA_IA = "55555555-5555-4555-8555-555555555551";
const MSG_DO_CLIENTE = "55555555-5555-4555-8555-555555555552";
const MSG_DA_VIZINHA = "55555555-5555-4555-8555-555555555599";
const CONTATO = "66666666-6666-4666-8666-666666666666";

type Linha = Record<string, unknown>;
const banco: Record<string, Linha[]> = {};
let erroDeLeituraDaOrg = false;
let proximoId = 1;

/** Um PostgREST de bolso: o suficiente para as cadeias que as rotas usam. */
function consulta(tabela: string) {
  const filtros: Array<(l: Linha) => boolean> = [];
  let operacao: "select" | "insert" | "update" = "select";
  let carga: Linha = {};
  let limite: number | null = null;
  const executar = () => {
    if (tabela === "organizations" && erroDeLeituraDaOrg && operacao === "select") {
      return { data: null, error: { message: "falhou" } };
    }
    if (operacao === "insert") {
      const nova = { id: `00000000-0000-4000-8000-${String(proximoId++).padStart(12, "0")}`, created_at: new Date(proximoId).toISOString(), updated_at: new Date(proximoId).toISOString(), incorporado_na_versao: null, ...carga };
      (banco[tabela] ??= []).push(nova);
      return { data: [{ ...nova }], error: null };
    }
    const achadas = (banco[tabela] ?? []).filter((l) => filtros.every((f) => f(l)));
    if (operacao === "update") {
      for (const l of achadas) Object.assign(l, carga);
      return { data: achadas.map((l) => ({ ...l })), error: null };
    }
    // Cópia, como o banco de verdade devolve: a rota que lê o "antes" e depois
    // grava não pode ver o "antes" mudar por baixo dela.
    const copias = achadas.map((l) => ({ ...l }));
    return { data: limite === null ? copias : copias.slice(0, limite), error: null };
  };
  const umaLinha = () => {
    const r = executar();
    return { data: r.data?.[0] ?? null, error: r.error };
  };
  const q = {
    select: () => q,
    insert: (linha: Linha) => { operacao = "insert"; carga = linha; return q; },
    update: (patch: Linha) => { operacao = "update"; carga = patch; return q; },
    eq: (coluna: string, valor: unknown) => { filtros.push((l) => l[coluna] === valor); return q; },
    is: (coluna: string, valor: unknown) => { filtros.push((l) => (l[coluna] ?? null) === valor); return q; },
    order: () => q,
    limit: (n: number) => { limite = n; return q; },
    maybeSingle: async () => umaLinha(),
    single: async () => umaLinha(),
    then: (resolver: (r: { data: Linha[] | null; error: { message: string } | null }) => unknown) =>
      Promise.resolve(executar()).then(resolver),
  };
  return q;
}

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: (tabela: string) => consulta(tabela) }) }));

const rotaDosAjustes = await import("@/app/api/v1/ai/ajustes/route");
const rotaDoAjuste = await import("@/app/api/v1/ai/ajustes/[id]/route");
const rotaDaChave = await import("@/app/api/v1/settings/ajuste-pela-conversa/route");

function sessao(role: Role, dono: boolean) {
  const user: AuthUser = {
    id: USUARIO,
    email: "a@example.com",
    full_name: null,
    avatar_url: null,
    is_platform_admin: dono,
    platform_admin_scope: dono ? "full" : null,
    idioma: "pt-BR" as const,
    organizations: [{ organization_id: ORG, organization_name: "Org", role }],
  };
  vi.mocked(requireRole).mockImplementation(async (min: Role) =>
    dono || ROLE_RANK[role] >= ROLE_RANK[min]
      ? { ok: true, user, org: { orgId: ORG, name: "Org", role } }
      : { ok: false, response: fail("forbidden_role", `Requer role >= ${min}.`, 403, {}) },
  );
}

function ligar(config: Record<string, unknown> | null) {
  banco.organizations = [
    { id: ORG, settings: { routing: { mode: "round_robin" }, ...(config ? { ajuste_pela_conversa: config } : {}) } },
    { id: VIZINHA, settings: { ajuste_pela_conversa: { ligado: true } } },
  ];
}

const pedido = (metodo: string, caminho: string, corpo?: unknown) =>
  new NextRequest(`http://localhost${caminho}`, {
    method: metodo,
    ...(corpo === undefined ? {} : { body: JSON.stringify(corpo), headers: { "content-type": "application/json" } }),
  });
const criar = (corpo: unknown) => rotaDosAjustes.POST(pedido("POST", "/api/v1/ai/ajustes", corpo));
const listar = (query = "") => rotaDosAjustes.GET(pedido("GET", `/api/v1/ai/ajustes${query}`));
const mudar = (id: string, corpo: unknown) =>
  rotaDoAjuste.PATCH(pedido("PATCH", `/api/v1/ai/ajustes/${id}`, corpo), { params: Promise.resolve({ id }) });

const ajusteValido = { message_id: MSG_DA_IA, agent_id: AGENTE, nao_faca: "Repetir o nome", faca: "Use o nome uma vez." };

beforeEach(() => {
  erroDeLeituraDaOrg = false;
  proximoId = 1;
  for (const t of Object.keys(banco)) delete banco[t];
  ligar({ ligado: true });
  banco.ai_agents = [
    { id: AGENTE, organization_id: ORG, name: "Alice", archived_at: null },
    { id: OUTRO_AGENTE, organization_id: ORG, name: "Bia", archived_at: null },
    { id: AGENTE_DA_VIZINHA, organization_id: VIZINHA, name: "Vizinha", archived_at: null },
  ];
  banco.conversations = [{ id: CONVERSA, organization_id: ORG, active_ai_agent_id: AGENTE }];
  banco.contacts = [{ id: CONTATO, organization_id: ORG, name: "Maria Souza", display_name: "Mari", address_book_name: null }];
  banco.messages = [
    { id: MSG_DA_IA, organization_id: ORG, conversation_id: CONVERSA, contact_id: CONTATO, sent_via: "ai", direction: "outbound", type: "text" },
    { id: MSG_DO_CLIENTE, organization_id: ORG, conversation_id: CONVERSA, contact_id: CONTATO, sent_via: "user", direction: "inbound", type: "text" },
    { id: MSG_DA_VIZINHA, organization_id: VIZINHA, conversation_id: "c-viz", contact_id: null, sent_via: "ai", direction: "outbound", type: "text" },
  ];
  banco.ai_ajustes_pela_conversa = [
    { id: "77777777-7777-4777-8777-777777777799", organization_id: VIZINHA, agent_id: AGENTE_DA_VIZINHA, conversation_id: "c-viz", message_id: MSG_DA_VIZINHA, nao_faca: null, faca: "Da vizinha.", estado: "ativo", created_by: null },
  ];
  vi.mocked(audit).mockClear();
});

const daOrg = () => (banco.ai_ajustes_pela_conversa ?? []).filter((a) => a.organization_id === ORG);

describe("GET /api/v1/ai/ajustes", () => {
  it("chave desligada: ninguém pode, e a resposta é 200 com listas vazias", async () => {
    ligar(null);
    sessao("admin", true);
    const corpo = await (await listar()).json();
    expect(corpo.data).toEqual({ pode: false, agentes: [], agente_da_conversa: null, itens: [] });
  });

  it("chave ligada: o administrador da instalação vê os agentes, o agente da conversa e só os ajustes da empresa", async () => {
    sessao("viewer", true);
    await criar(ajusteValido);
    const corpo = await (await listar(`?conversation_id=${CONVERSA}`)).json();
    expect(corpo.data.pode).toBe(true);
    expect(corpo.data.agentes.map((a: { name: string }) => a.name)).toEqual(["Alice", "Bia"]);
    expect(corpo.data.agente_da_conversa).toBe(AGENTE);
    expect(corpo.data.itens).toHaveLength(1);
    expect(corpo.data.itens[0].message_id).toBe(MSG_DA_IA);
  });

  it("a lista da empresa traz o nome de quem ajustou e nada da vizinha", async () => {
    sessao("viewer", true);
    await criar(ajusteValido);
    const corpo = await (await listar()).json();
    expect(corpo.data.itens.map((i: { faca: string }) => i.faca)).toEqual(["Use o nome uma vez."]);
    expect(corpo.data.itens[0].autor_nome).toBe("Quem Ajustou");
  });

  it("administrador da empresa só com a segunda chave; gerente nunca", async () => {
    sessao("admin", false);
    expect((await (await listar()).json()).data.pode).toBe(false);
    ligar({ ligado: true, admin_do_escritorio: true });
    expect((await (await listar()).json()).data.pode).toBe(true);
    sessao("manager", false);
    expect((await (await listar()).json()).data.pode).toBe(false);
  });
});

describe("POST /api/v1/ai/ajustes", () => {
  it("grava com a organização da sessão, a conversa da mensagem e quem ajustou; audita sem o texto", async () => {
    sessao("viewer", true);
    const res = await criar(ajusteValido);
    expect(res.status).toBe(201);
    expect(daOrg()).toHaveLength(1);
    expect(daOrg()[0]).toMatchObject({
      organization_id: ORG,
      agent_id: AGENTE,
      conversation_id: CONVERSA,
      message_id: MSG_DA_IA,
      nao_faca: "Repetir o nome",
      faca: "Use o nome uma vez.",
      estado: "ativo",
      created_by: USUARIO,
    });
    const chamada = vi.mocked(audit).mock.calls[0]![0];
    expect(chamada).toMatchObject({
      action: "ai.ajuste_pela_conversa_criado",
      organizationId: ORG,
      metadata: { agent_id: AGENTE, alcance: "agente", message_id: MSG_DA_IA },
    });
    expect(JSON.stringify(chamada)).not.toContain("Use o nome");
  });

  it("tira o nome do contato e número longo antes de gravar; 'não faça' vazio vira nulo", async () => {
    sessao("viewer", true);
    const res = await criar({
      message_id: MSG_DA_IA,
      agent_id: null,
      nao_faca: "   ",
      faca: "Não chame a Maria de querida\nnem peça o 31 99876-5432",
    });
    expect(res.status).toBe(201);
    expect(daOrg()[0]).toMatchObject({
      agent_id: null,
      nao_faca: null,
      faca: "Não chame a [nome] de querida nem peça o [número]",
    });
  });

  it("chave desligada, ou quem não pode: 403 e nada gravado", async () => {
    ligar(null);
    sessao("admin", true);
    expect((await criar(ajusteValido)).status).toBe(403);
    ligar({ ligado: true });
    sessao("admin", false);
    expect((await criar(ajusteValido)).status).toBe(403);
    sessao("manager", false);
    expect((await criar(ajusteValido)).status).toBe(403);
    expect(daOrg()).toHaveLength(0);
  });

  it("mensagem de outra empresa não existe para esta (404)", async () => {
    sessao("viewer", true);
    expect((await criar({ ...ajusteValido, message_id: MSG_DA_VIZINHA })).status).toBe(404);
    expect(daOrg()).toHaveLength(0);
  });

  it("só mensagem de texto escrita pela IA (422)", async () => {
    sessao("viewer", true);
    expect((await criar({ ...ajusteValido, message_id: MSG_DO_CLIENTE })).status).toBe(422);
    banco.messages!.find((m) => m.id === MSG_DA_IA)!.type = "audio";
    expect((await criar(ajusteValido)).status).toBe(422);
    expect(daOrg()).toHaveLength(0);
  });

  it("agente de outra empresa, ou arquivado, não recebe ajuste (422)", async () => {
    sessao("viewer", true);
    expect((await criar({ ...ajusteValido, agent_id: AGENTE_DA_VIZINHA })).status).toBe(422);
    banco.ai_agents!.find((a) => a.id === AGENTE)!.archived_at = "2026-12-01T00:00:00Z";
    expect((await criar(ajusteValido)).status).toBe(422);
    expect(daOrg()).toHaveLength(0);
  });

  it.each([
    ["sem o 'faça'", { message_id: MSG_DA_IA, agent_id: AGENTE }],
    ["'faça' só com espaços", { ...ajusteValido, faca: "   " }],
    ["'faça' acima do teto de tamanho", { ...ajusteValido, faca: "a".repeat(301) }],
    ["'não faça' acima do teto de tamanho", { ...ajusteValido, nao_faca: "a".repeat(201) }],
    ["organização no corpo", { ...ajusteValido, organization_id: VIZINHA }],
    ["mensagem que não é uuid", { ...ajusteValido, message_id: "abc" }],
    ["sem dizer para quem vale", { message_id: MSG_DA_IA, faca: "x" }],
  ])("recusa %s (422) e não grava", async (_rotulo, corpo) => {
    sessao("viewer", true);
    expect((await criar(corpo)).status).toBe(422);
    expect(daOrg()).toHaveLength(0);
  });

  it("no teto, o próximo ajuste do mesmo agente é recusado (409); o de outro agente ainda cabe", async () => {
    sessao("viewer", true);
    for (let i = 0; i < TETO_DE_AJUSTES_ATIVOS_POR_AGENTE; i++) {
      expect((await criar({ ...ajusteValido, faca: `Regra ${i}` })).status).toBe(201);
    }
    const res = await criar({ ...ajusteValido, faca: "Mais uma" });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("ajustes_no_teto");
    expect((await criar({ ...ajusteValido, agent_id: OUTRO_AGENTE })).status).toBe(201);
    // Para TODOS não cabe: estouraria o agente que já está no teto.
    expect((await criar({ ...ajusteValido, agent_id: null })).status).toBe(409);
    expect(daOrg()).toHaveLength(TETO_DE_AJUSTES_ATIVOS_POR_AGENTE + 1);
  });

  it("os ajustes da vizinha não entram na conta do teto desta empresa", async () => {
    for (let i = 0; i < TETO_DE_AJUSTES_ATIVOS_POR_AGENTE; i++) {
      banco.ai_ajustes_pela_conversa!.push({ id: `viz-${i}`, organization_id: VIZINHA, agent_id: null, estado: "ativo", faca: "x" });
    }
    sessao("viewer", true);
    expect((await criar(ajusteValido)).status).toBe(201);
  });
});

describe("PATCH /api/v1/ai/ajustes/:id", () => {
  async function umAjuste(): Promise<string> {
    sessao("viewer", true);
    return (await (await criar(ajusteValido)).json()).data.id as string;
  }

  it("desliga, religa e audita de/para", async () => {
    const id = await umAjuste();
    expect((await mudar(id, { estado: "desligado" })).status).toBe(200);
    expect(daOrg()[0]!.estado).toBe("desligado");
    expect((await mudar(id, { estado: "ativo" })).status).toBe(200);
    expect(daOrg()[0]!.estado).toBe("ativo");
    expect(vi.mocked(audit)).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "ai.ajuste_pela_conversa_estado_alterado",
        metadata: { de: "desligado", para: "ativo", agent_id: AGENTE },
      }),
    );
  });

  it("incorporado guarda a versão; voltar a ativo limpa", async () => {
    const id = await umAjuste();
    expect((await mudar(id, { estado: "incorporado", versao: 7 })).status).toBe(200);
    expect(daOrg()[0]).toMatchObject({ estado: "incorporado", incorporado_na_versao: 7 });
    expect((await mudar(id, { estado: "ativo" })).status).toBe(200);
    expect(daOrg()[0]).toMatchObject({ estado: "ativo", incorporado_na_versao: null });
  });

  it("religar passa pelo teto (409)", async () => {
    const id = await umAjuste();
    await mudar(id, { estado: "desligado" });
    for (let i = 0; i < TETO_DE_AJUSTES_ATIVOS_POR_AGENTE; i++) await criar({ ...ajusteValido, faca: `Regra ${i}` });
    expect((await mudar(id, { estado: "ativo" })).status).toBe(409);
    expect(daOrg().find((a) => a.id === id)!.estado).toBe("desligado");
  });

  it("ajuste da vizinha não existe para esta empresa (404) e segue intacto", async () => {
    sessao("viewer", true);
    const daVizinha = "77777777-7777-4777-8777-777777777799";
    expect((await mudar(daVizinha, { estado: "desligado" })).status).toBe(404);
    expect(banco.ai_ajustes_pela_conversa!.find((a) => a.id === daVizinha)!.estado).toBe("ativo");
  });

  it("quem não pode, estado fora do vocabulário e id torto", async () => {
    const id = await umAjuste();
    expect((await mudar(id, { estado: "apagado" })).status).toBe(422);
    expect((await mudar("nao-e-uuid", { estado: "desligado" })).status).toBe(400);
    sessao("admin", false);
    expect((await mudar(id, { estado: "desligado" })).status).toBe(403);
    expect(daOrg()[0]!.estado).toBe("ativo");
  });
});

describe("/api/v1/settings/ajuste-pela-conversa", () => {
  const gravar = (corpo: unknown) => rotaDaChave.PATCH(pedido("PATCH", "/api/v1/settings/ajuste-pela-conversa", corpo));
  const settingsDaOrg = () => banco.organizations!.find((o) => o.id === ORG)!.settings;

  it("GET sem a chave devolve DESLIGADA, e diz se quem lê pode configurar", async () => {
    ligar(null);
    sessao("manager", false);
    expect((await (await rotaDaChave.GET()).json()).data).toEqual({ ligado: false, admin_do_escritorio: false, pode_configurar: false });
    sessao("viewer", true);
    expect((await (await rotaDaChave.GET()).json()).data.pode_configurar).toBe(true);
  });

  it("só o administrador da instalação liga — o da empresa recebe 403", async () => {
    ligar(null);
    sessao("admin", false);
    expect((await gravar({ ligado: true, admin_do_escritorio: true })).status).toBe(403);
    expect(settingsDaOrg()).toEqual({ routing: { mode: "round_robin" } });
  });

  it("liga SEM apagar as outras chaves, só na empresa da sessão, e audita", async () => {
    ligar(null);
    sessao("viewer", true);
    expect((await gravar({ ligado: true, admin_do_escritorio: false })).status).toBe(200);
    expect(settingsDaOrg()).toEqual({
      routing: { mode: "round_robin" },
      ajuste_pela_conversa: { ligado: true, admin_do_escritorio: false },
    });
    expect(vi.mocked(audit)).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "settings.ajuste_pela_conversa_atualizado",
        organizationId: ORG,
        metadata: { ligado: true, admin_do_escritorio: false },
      }),
    );
  });

  it.each([
    ["texto no lugar do booleano", { ligado: "true" }],
    ["chave a mais", { ligado: true, outra: 1 }],
    ["corpo vazio", {}],
  ])("recusa %s (422) e não grava", async (_rotulo, corpo) => {
    ligar(null);
    sessao("viewer", true);
    expect((await gravar(corpo)).status).toBe(422);
    expect(settingsDaOrg()).toEqual({ routing: { mode: "round_robin" } });
  });

  it("leitura que falhou NÃO vira gravação (apagaria o settings inteiro)", async () => {
    sessao("viewer", true);
    erroDeLeituraDaOrg = true;
    expect((await gravar({ ligado: false })).status).toBe(500);
    erroDeLeituraDaOrg = false;
    expect(settingsDaOrg()).toEqual({ routing: { mode: "round_robin" }, ajuste_pela_conversa: { ligado: true } });
  });
});

describe("salvar não chama IA", () => {
  it.each([
    "app/api/v1/ai/ajustes/route.ts",
    "app/api/v1/ai/ajustes/[id]/route.ts",
    "lib/ai/ajustes-pela-conversa/texto.ts",
    "lib/ai/ajustes-pela-conversa/servidor.ts",
  ])("%s não importa cliente de modelo nem grava em llm_calls", (arquivo) => {
    const fonte = readFileSync(arquivo, "utf8");
    expect(fonte).not.toMatch(/from ["']ai["']|@ai-sdk|generateText|streamText|llm_calls|ai_invocations|\/gateway/);
  });
});
