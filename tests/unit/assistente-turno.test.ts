/**
 * PC-107 — o turno do assistente, com o modelo DUBLADO: nada aqui chama IA.
 *
 * O dublê escolhe as ferramentas; o que se mede é o que o código faz com a
 * escolha: quem pode propor, o que é recusado, a sugestão que inventa número e a
 * conta de tokens.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { lerConfig } from "@/lib/channels/agenda-dos-grupos/regras";
import type { ContextoDoEscritorio } from "@/lib/assistente/contexto";
import type { PedidoDeTurno } from "@/lib/assistente/turno";

type Ferramentas = Record<string, { execute: (args: unknown, o?: unknown) => Promise<unknown>; inputSchema: { safeParse: (x: unknown) => { success: boolean } } }>;
const modelo = vi.hoisted(() => ({
  roteiro: [] as Array<[string, unknown]>,
  devolucoes: [] as unknown[],
  pedido: null as null | { system: string; purpose: string; tools: Record<string, unknown>; messages: unknown[] },
  texto: "",
}));
vi.mock("@/lib/agent-engine/edge/llm/run-model-call", async (original) => ({
  ...(await original<object>()),
  runModelCall: vi.fn(async (_db: unknown, _cfg: unknown, p: { system: string; purpose: string; tools: Ferramentas; messages: unknown[]; pararQuando: (l: unknown) => boolean }) => {
    modelo.pedido = p;
    modelo.devolucoes = [];
    const steps = [];
    for (const [nome, args] of modelo.roteiro) {
      if (!p.tools[nome]) throw new Error(`ferramenta fora do alcance: ${nome}`);
      modelo.devolucoes.push(await p.tools[nome]!.execute(args));
      steps.push({ usage: { inputTokens: 1000, outputTokens: 50 } });
      if (p.pararQuando({ steps })) break;
    }
    return { result: { steps, text: modelo.texto, usage: { inputTokens: 1000, outputTokens: 50 } } };
  }),
}));
const { rodarTurno } = await import("@/lib/assistente/turno");

const CARD = { id: "card-1", titulo: "Ana", pipeline_id: "f", stage_id: "id-da-etapa-1", tags: [], owner_user_id: null, custom_fields: {}, final_do_telefone: "4321" };
const contexto = (): ContextoDoEscritorio => ({
  fuso: "America/Sao_Paulo",
  nome: "Escritório X",
  funis: new Map([["F1", { id: "id-do-funil", nome: "Vendas" }]]),
  etapas: new Map([
    ["E1", { id: "id-da-etapa-1", nome: "Novo", pipeline_id: "f", funil: "Vendas", fecha: null }],
    ["E2", { id: "id-da-etapa-2", nome: "Agendado", pipeline_id: "f", funil: "Vendas", fecha: null }],
  ]),
  campos: new Map(),
  pessoas: new Map(),
  numeros: new Map(),
  grupos: new Map(),
  automacoes: new Map(),
  cards: new Map(),
  enquetes: [],
  agenda_dos_grupos: lerConfig(null),
});
const turno = (extra: Partial<PedidoDeTurno> = {}) =>
  rodarTurno({
    pool: {} as never,
    cfg: {} as never,
    orgId: "org",
    quem: { id: "u", nome: "Carla" },
    podeMudar: true,
    ehAdmin: true,
    semPedidos: false,
    contexto: contexto(),
    leitura: { ajuda: () => ({ telas: [], recursos: [] }), cards: async () => [CARD], meuDia: async () => ({}) },
    historico: [],
    texto: "mova a Ana para agendado",
    agora: new Date("2027-01-04T13:00:00Z"),
    t: (s) => s,
    ...extra,
  });
const mover = { acao: { tipo: "mover_card", card: "C1", etapa: "E2" } };

beforeEach(() => {
  modelo.roteiro = [];
  modelo.texto = "";
});

describe("turno do assistente", () => {
  it("⭐ busca o card, propõe, e o fim é uma PRÉVIA: nada é executado", async () => {
    modelo.roteiro = [["buscar_card", { nome: "Ana" }], ["propor", mover], ["responder", { texto: "não chega aqui" }]];
    const r = await turno();
    expect(r.fim).toMatchObject({ tipo: "pedido", acao: { tipo: "mover_card", lead_id: "card-1", para: { id: "id-da-etapa-2" } } });
    expect(r.tokens).toBe(2100);
    expect(modelo.pedido?.purpose).toBe("assistente_interno");
    // O id do banco não vai para o modelo: ele trabalha com o apelido.
    expect(JSON.stringify(modelo.devolucoes[0])).toContain("C1");
    expect(JSON.stringify(modelo.devolucoes[0])).not.toContain("card-1");
    expect(modelo.pedido?.system).toContain("E1 Vendas › Novo");
    expect(modelo.pedido?.system).not.toMatch(/id-d[ao]-/);
  });

  it("⭐ a hora vai na mensagem: as instruções são as mesmas de um minuto para o outro (cache)", async () => {
    modelo.roteiro = [["responder", { texto: "ok" }]];
    await turno();
    const antes = modelo.pedido!.system;
    expect(JSON.stringify(modelo.pedido!.messages)).toContain("[Agora é segunda, 04/01, às 10h de 2027]");
    await turno({ agora: new Date("2027-01-04T15:31:00Z") });
    expect(modelo.pedido!.system).toBe(antes);
  });

  it("ação recusada volta como erro para o modelo corrigir, e não vira prévia", async () => {
    modelo.roteiro = [["propor", mover], ["perguntar", { texto: "Qual Ana?", opcoes: ["Ana B", "Ana C"] }]];
    const r = await turno();
    expect(modelo.devolucoes[0]).toEqual({ erro: expect.stringContaining("buscar_card") });
    expect(r.fim).toEqual({ tipo: "pergunta", texto: "Qual Ana?", opcoes: ["Ana B", "Ana C"] });
  });

  it("⭐ atendente e fatia esgotada: a IA nem recebe as ferramentas de mudança", async () => {
    modelo.roteiro = [["responder", { texto: "ok" }]];
    for (const extra of [{ podeMudar: false }, { semPedidos: true }]) {
      await turno(extra);
      expect(Object.keys(modelo.pedido!.tools).sort()).toEqual(["buscar_ajuda", "meu_dia", "perguntar", "responder"]);
      expect(modelo.pedido!.system).not.toContain("Etapas dos funis");
    }
    await turno();
    expect(Object.keys(modelo.pedido!.tools)).toContain("propor");
  });

  it("⭐ sugestão que inventa número ou promete resultado some; a boa fica", async () => {
    const com = async (texto: string) => {
      modelo.roteiro = [["buscar_card", { nome: "Ana" }], ["propor", { ...mover, sugestao: { texto, pedido: "faça isso também" } }]];
      const r = await turno();
      return r.fim.tipo === "pedido" ? r.fim.sugestao : undefined;
    };
    expect(await com("Assim você converte 30% mais.")).toBeNull();
    expect(await com("Isso garante a resposta.")).toBeNull();
    expect(await com("Quer que eu também crie uma tarefa para ligar?")).toEqual({ texto: "Quer que eu também crie uma tarefa para ligar?", pedido: "faça isso também" });
  });

  it("modelo que só escreve texto vira resposta; mudo, pede para escrever de outro jeito", async () => {
    modelo.texto = "Fica em Contatos.";
    expect((await turno()).fim).toEqual({ tipo: "resposta", texto: "Fica em Contatos.", link: null });
    modelo.texto = "";
    expect((await turno()).fim).toMatchObject({ tipo: "resposta", texto: expect.stringContaining("outro jeito") });
  });

  it("⭐ as instruções proíbem o que a OAB proíbe e o que é do dono", async () => {
    modelo.roteiro = [["responder", { texto: "ok" }]];
    await turno();
    const s = modelo.pedido!.system;
    expect(s).toMatch(/nunca prometer resultado, prazo ou causa ganha/i);
    expect(s).toMatch(/não fala de custo da IA, modelo de IA/i);
    expect(s).toMatch(/Você NÃO executa/);
  });
});
