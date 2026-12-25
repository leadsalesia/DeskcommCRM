/**
 * PC-107 — "Confirmar" e "Desfazer": a mudança só acontece com a confirmação de
 * quem pediu, uma vez só, pelas mesmas rotas da tela, e o Desfazer devolve o que
 * era. E a porta da conversa: chave desligada e atendente.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fail, ok } from "@/lib/api/wrappers";
import { ROLE_RANK, type Role } from "@/lib/auth/types";

const ORG = "11111111-1111-4111-8111-111111111111";
const EU = "22222222-2222-4222-8222-222222222222";
const PEDIDO = "33333333-3333-4333-8333-333333333333";
const CARD = "44444444-4444-4444-8444-444444444444";
const [NOVO, AGENDADO] = ["55555555-5555-4555-8555-555555555551", "55555555-5555-4555-8555-555555555552"];

type Linha = Record<string, unknown>;
const banco = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  pedido: {} as Record<string, unknown>,
  card: {} as Record<string, unknown>,
  regra: {} as Record<string, unknown>,
  tarefa: {} as Record<string, unknown>,
  enquetes: [] as Array<{ patch: unknown; filtros: unknown }>,
  postagens: [] as unknown[],
  inseridos: [] as Array<{ tabela: string; linha: unknown }>,
  papel: "manager" as string,
}));
/** O jsonb guarda as chaves por tamanho e depois por letra: quem lê de volta não acha a ordem que gravou. */
const comoJsonb = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(comoJsonb)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)).map(([k, x]) => [k, comoJsonb(x)]))
      : v;
const rotas = vi.hoisted(() => ({
  mover: vi.fn(),
  mudar: vi.fn(),
  criarRegra: vi.fn(),
  mudarRegra: vi.fn(),
  programar: vi.fn(),
  cancelar: vi.fn(),
  criarTarefa: vi.fn(),
  apagarTarefa: vi.fn(),
  turno: vi.fn(),
  email: vi.fn(async () => undefined),
}));

vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined), isServiceRoleConfigured: () => true }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async (min: Role) =>
    ROLE_RANK[banco.papel as Role] >= ROLE_RANK[min]
      ? { ok: true, user: { id: EU, full_name: "Carla", idioma: "pt-BR" }, org: { orgId: ORG, role: banco.papel } }
      : { ok: false, response: fail("forbidden_role", "papel", 403, {}) },
  ),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      const filtros: Array<[string, unknown]> = [];
      let patch: Linha | null = null;
      const alvo = () => (tabela === "organizations" ? { settings: banco.settings } : tabela === "crm_leads" ? banco.card : tabela === "automation_rules" ? banco.regra : tabela === "crm_tasks" ? banco.tarefa : banco.pedido);
      const q: Record<string, unknown> = {};
      const mesmo = () => q;
      Object.assign(q, {
        select: mesmo,
        order: mesmo,
        limit: mesmo,
        in: mesmo,
        gte: (c: string, v: string) => (filtros.push([`>=${c}`, v]), q),
        eq: (c: string, v: unknown) => (filtros.push([c, v]), q),
        update: (p: Linha) => ((patch = p), q),
        // Update esperado direto (sem ler de volta): só a enquete aposentada faz isso.
        then: (ok: (r: { data: unknown[]; error: null }) => void) => (
          tabela === "enquetes_do_grupo" && patch && banco.enquetes.push({ patch, filtros }), ok({ data: tabela === "agenda_grupos_postagens" ? banco.postagens : [], error: null })
        ),
        insert: async (linha: unknown) => (banco.inseridos.push({ tabela, linha }), { error: null }),
        maybeSingle: async () => {
          const l = alvo();
          if (tabela === "crm_leads" && filtros.some(([c]) => c === "stage_id")) return { data: { position_in_stage: 7000 }, error: null };
          const casa = filtros.every(([c, v]) => (c.startsWith(">=") ? String(l[c.slice(2)]) >= String(v) : tabela !== "assistente_pedidos" || l[c] === v));
          if (!casa) return { data: null, error: null };
          if (patch) Object.assign(l, comoJsonb(patch));
          return { data: { ...l }, error: null };
        },
      });
      return q;
    },
  }),
}));
vi.mock("@/app/api/v1/leads/[id]/move/route", () => ({ POST: rotas.mover }));
vi.mock("@/app/api/v1/leads/[id]/route", () => ({ PATCH: rotas.mudar }));
vi.mock("@/app/api/v1/automation-rules/route", () => ({ POST: rotas.criarRegra }));
vi.mock("@/app/api/v1/automation-rules/[id]/route", () => ({ PATCH: rotas.mudarRegra }));
vi.mock("@/app/api/v1/agenda-dos-grupos/postagens/route", () => ({ POST: rotas.programar }));
vi.mock("@/app/api/v1/agenda-dos-grupos/postagens/[id]/route", () => ({ DELETE: rotas.cancelar }));
vi.mock("@/app/api/v1/tasks/route", () => ({ POST: rotas.criarTarefa }));
vi.mock("@/app/api/v1/tasks/[id]/route", () => ({ DELETE: rotas.apagarTarefa }));
vi.mock("@/lib/cobranca/emails", () => ({ avisarDonosDaInstalacao: rotas.email }));
vi.mock("@/lib/assistente/turno", () => ({ rodarTurno: rotas.turno }));

const { retratoDaRegra } = await import("@/lib/assistente/contexto");
const { POST: confirmar } = await import("@/app/api/v1/assistente/pedidos/[id]/confirmar/route");
const { POST: desfazer } = await import("@/app/api/v1/assistente/pedidos/[id]/desfazer/route");
const { POST: escrever } = await import("@/app/api/v1/assistente/mensagens/route");

const ir = async (rota: typeof confirmar) => {
  const r = await rota(new NextRequest("http://x/y", { method: "POST" }), { params: Promise.resolve({ id: PEDIDO }) });
  return { status: r.status, corpo: (await r.json()) as { data?: { pedido: Linha }; error?: { message: string } } };
};
const corpoDe = async (f: ReturnType<typeof vi.fn>, n = 0) => (f.mock.calls[n]![0] as NextRequest).json() as Promise<Linha>;
const moverAcao = { tipo: "mover_card", lead_id: CARD, card: "Ana", de: { id: NOVO, nome: "Novo" }, para: { id: AGENDADO, nome: "Agendado" } };

beforeEach(() => {
  vi.clearAllMocks();
  banco.papel = "manager";
  banco.settings = { assistente_interno: { ligado: true } };
  banco.inseridos = [];
  banco.enquetes = [];
  banco.postagens = [];
  banco.regra = { id: "regra-1", name: "Regra", is_active: false, trigger_event: "lead.created", trigger_config: {}, conditions: [], actions: [{ type: "add_tag", config: { tags: ["a"] } }] };
  banco.card = { stage_id: NOVO, updated_at: "2027-01-04T10:00:00Z", tags: ["novo"], owner_user_id: null, custom_fields: {} };
  banco.pedido = { id: PEDIDO, organization_id: ORG, user_id: EU, status: "proposto", acao: moverAcao, desfazer: null, tipo: "mover_card", created_at: new Date().toISOString() };
  rotas.mover.mockImplementation(async (req: NextRequest) => {
    banco.card.stage_id = ((await req.clone().json()) as Linha).stage_id;
    return ok({ id: CARD }, {});
  });
});

describe("confirmar", () => {
  it("⭐ move pela rota da tela, no fim da etapa, e guarda como voltar", async () => {
    const r = await ir(confirmar);
    expect(r.status).toBe(200);
    expect(await corpoDe(rotas.mover)).toEqual({ stage_id: AGENDADO, position_in_stage: 8000, expected_updated_at: "2027-01-04T10:00:00Z" });
    expect(banco.pedido).toMatchObject({ status: "feito", desfazer: { tipo: "mover_card", lead_id: CARD, de: AGENDADO, para: NOVO } });
  });

  it("⭐ dois toques fazem uma vez só", async () => {
    await ir(confirmar);
    expect((await ir(confirmar)).status).toBe(409);
    expect(rotas.mover).toHaveBeenCalledTimes(1);
  });

  it("⭐ pedido de outra pessoa, de outra empresa ou vencido não executa", async () => {
    for (const troca of [{ user_id: CARD }, { organization_id: CARD }, { created_at: new Date(Date.now() - 25 * 3_600_000).toISOString() }]) {
      Object.assign(banco.pedido, { user_id: EU, organization_id: ORG, created_at: new Date().toISOString(), status: "proposto", ...troca });
      expect((await ir(confirmar)).status).toBe(409);
    }
    expect(rotas.mover).not.toHaveBeenCalled();
  });

  it("⭐ atendente e chave desligada não executam", async () => {
    banco.papel = "agent";
    expect((await ir(confirmar)).status).toBe(403);
    banco.papel = "admin";
    banco.settings = {};
    expect((await ir(confirmar)).status).toBe(403);
    expect(rotas.mover).not.toHaveBeenCalled();
  });

  it("⭐ o card andou depois da prévia: não mexe e diz por quê", async () => {
    banco.card.stage_id = AGENDADO;
    const r = await ir(confirmar);
    expect(rotas.mover).not.toHaveBeenCalled();
    expect(r.corpo.data!.pedido).toMatchObject({ status: "falhou", erro: expect.stringContaining("mudou de etapa") });
  });

  it("a recusa da rota chega para a pessoa com a frase da rota", async () => {
    rotas.mover.mockResolvedValue(fail("validation_failed", "Preencha o campo Benefício antes.", 422, {}));
    expect((await ir(confirmar)).corpo.data!.pedido).toMatchObject({ status: "falhou", erro: "Preencha o campo Benefício antes." });
  });

  it("⭐ automação: cria e liga; se não ligou, diz que ficou desligada", async () => {
    banco.pedido.acao = { tipo: "criar_automacao", corpo: { name: "Regra" }, rotulos: {} };
    rotas.criarRegra.mockResolvedValue(ok({ id: "regra-1", is_active: false }, {}));
    rotas.mudarRegra.mockResolvedValue(ok({ ...banco.regra, is_active: true }, {}));
    await ir(confirmar);
    expect(await corpoDe(rotas.mudarRegra)).toEqual({ is_active: true });
    expect(banco.pedido).toMatchObject({ status: "feito", desfazer: { tipo: "ligar_automacao", regra_id: "regra-1", ligar: false, retrato: retratoDaRegra(banco.regra) } });

    Object.assign(banco.pedido, { status: "proposto" });
    rotas.mudarRegra.mockResolvedValue(fail("forbidden", "Sem número.", 403, {}));
    expect((await ir(confirmar)).corpo.data!.pedido).toMatchObject({ status: "falhou", erro: expect.stringContaining("desligada: Sem número.") });
  });

  it("⭐ enquete nova: só o administrador, e o voto nela não chama ninguém", async () => {
    banco.pedido.acao = { tipo: "postar_no_grupo", corpo: { tipo: "enquete" }, enquete_nova: { codigo: "x-1", pergunta: "Qual?", opcoes: ["A", "B"] } };
    rotas.programar.mockResolvedValue(ok({ serie_id: "s", postagens: [{ id: "p1" }] }, {}));
    await ir(confirmar);
    expect(rotas.programar).not.toHaveBeenCalled();
    banco.papel = "admin";
    banco.pedido.status = "proposto";
    await ir(confirmar);
    expect(banco.inseridos[0]).toMatchObject({ tabela: "enquetes_do_grupo", linha: { organization_id: ORG, so_postagem: true, opcoes: [{ valor: "A", chamar: false }, { valor: "B", chamar: false }] } });
    expect(banco.pedido).toMatchObject({ status: "feito", desfazer: { tipo: "cancelar_postagem", id: "p1", enquete: "x-1" } });

    // Desfazer tira a postagem E aposenta a enquete que nasceu com ela.
    rotas.cancelar.mockImplementation(async () => ok({ canceladas: 1 }, {}));
    await ir(desfazer);
    expect(banco.pedido.status).toBe("desfeito");
    // Outro pedido programou a MESMA enquete: ela fica, senão a postagem dele falharia.
    Object.assign(banco.pedido, { status: "feito", desfazer: { tipo: "cancelar_postagem", id: "p1", enquete: "x-1" } });
    banco.postagens = [{ id: "p2" }];
    await ir(desfazer);
    expect(banco.pedido.status).toBe("desfeito");
    expect(banco.enquetes).toEqual([{ patch: { ativa: false }, filtros: expect.arrayContaining([["organization_id", ORG], ["codigo", "x-1"], ["so_postagem", true]]) }]);
  });

  it("⭐ ligar automação: se ela foi mudada depois da prévia, não liga; e o Desfazer também confere", async () => {
    rotas.mudarRegra.mockImplementation(async () => ((banco.regra.is_active = !banco.regra.is_active), ok({ ...banco.regra }, {})));
    const acao = { tipo: "ligar_automacao", regra_id: "regra-1", nome: "Regra", ligar: true, retrato: retratoDaRegra(banco.regra) };
    banco.pedido.acao = acao;
    const texto = banco.regra.actions;
    banco.regra.actions = [{ type: "send_whatsapp_message", config: { template: "outro texto" } }];
    expect((await ir(confirmar)).corpo.data!.pedido).toMatchObject({ status: "falhou", erro: expect.stringContaining("foi mudada depois da prévia") });
    expect(rotas.mudarRegra).not.toHaveBeenCalled();

    banco.regra.actions = texto;
    banco.pedido.status = "proposto";
    await ir(confirmar);
    expect(banco.regra.is_active).toBe(true);
    banco.regra.conditions = [{ field: "lead.pipeline_id", op: "eq", value: "x" }];
    expect((await ir(desfazer)).corpo.data!.pedido).toMatchObject({ status: "feito", erro: expect.stringContaining("foi mudada depois da prévia") });
    banco.regra.conditions = [];
    await ir(desfazer);
    expect(banco.pedido.status).toBe("desfeito");
    expect(banco.regra.is_active).toBe(false);
  });

  it("⭐ tarefa que alguém já mudou não é apagada pelo Desfazer", async () => {
    banco.pedido.acao = { tipo: "criar_tarefa", corpo: { title: "Ligar" }, para: "Carla" };
    banco.tarefa = { title: "Ligar", description: null, due_date: null, assigned_to: EU, status: "pending" };
    rotas.criarTarefa.mockResolvedValue(ok({ task: { id: "t1" } }, {}));
    rotas.apagarTarefa.mockImplementation(async () => ok({}, {}));
    await ir(confirmar);
    banco.tarefa.status = "done";
    expect((await ir(desfazer)).corpo.data!.pedido).toMatchObject({ status: "feito", erro: expect.stringContaining("já foi mudada") });
    expect(rotas.apagarTarefa).not.toHaveBeenCalled();
    banco.tarefa.status = "pending";
    await ir(desfazer);
    expect(rotas.apagarTarefa).toHaveBeenCalledTimes(1);
    expect(banco.pedido.status).toBe("desfeito");
  });

  it("pedido sob medida vira `enviado` e avisa sem levar o texto do pedido no e-mail", async () => {
    banco.pedido.acao = { tipo: "chamar_o_time", resumo: "texto do escritório", time_faz: "y", eu_faco: null, escritorio: "Escritório X" };
    await ir(confirmar);
    expect(banco.pedido.status).toBe("enviado");
    expect(JSON.stringify(rotas.email.mock.calls)).not.toContain("texto do escritório");

    // O e-mail falhou: o pedido já está na lista de quem responde.
    banco.pedido.status = "proposto";
    rotas.email.mockRejectedValueOnce(new Error("sem smtp"));
    expect((await ir(confirmar)).status).toBe(200);
    expect(banco.pedido.status).toBe("enviado");
  });
});

describe("desfazer", () => {
  it("⭐ devolve o card para a etapa de antes", async () => {
    await ir(confirmar);
    const r = await ir(desfazer);
    expect(await corpoDe(rotas.mover, 1)).toMatchObject({ stage_id: NOVO });
    expect(r.corpo.data!.pedido).toMatchObject({ status: "desfeito" });
    expect((await ir(desfazer)).status).toBe(409);
  });

  it("⭐ se alguém mexeu no card depois, não sobrescreve", async () => {
    await ir(confirmar);
    banco.card.stage_id = "outra";
    expect((await ir(desfazer)).corpo.data!.pedido).toMatchObject({ status: "feito", erro: expect.stringContaining("mudou de etapa") });
    expect(rotas.mover).toHaveBeenCalledTimes(1);
  });

  it("postagem que já saiu: diz que não volta", async () => {
    Object.assign(banco.pedido, { status: "feito", desfazer: { tipo: "cancelar_postagem", id: "p1" } });
    rotas.cancelar.mockResolvedValue(ok({ canceladas: 0 }, {}));
    expect((await ir(desfazer)).corpo.data!.pedido).toMatchObject({ status: "feito", erro: "Já foi enviada. O que saiu não volta." });
  });
});

describe("a porta da conversa", () => {
  const mandar = (corpo: unknown) => escrever(new NextRequest("http://x/y", { method: "POST", body: JSON.stringify(corpo) }));
  it("⭐ chave desligada e texto vazio não chegam à IA", async () => {
    banco.settings = {};
    expect((await mandar({ texto: "oi" })).status).toBe(403);
    expect((await mandar({ texto: "  " })).status).toBe(422);
    banco.papel = "viewer";
    expect((await mandar({ texto: "oi" })).status).toBe(403);
    expect(rotas.turno).not.toHaveBeenCalled();
  });
});
