/**
 * PC-101 — a mensagem que o canal aceitou e não entregou deixa de aparecer como
 * enviada. O que se guarda aqui é a REGRA, com um dublê do client que registra
 * o que foi pedido.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EntregaConsultada } from "./types";

const consultar = vi.fn<(i: { externalId: string }) => Promise<EntregaConsultada>>();
vi.mock("./index", () => ({
  getAdapter: (p: string) => (p === "chatguru" ? { consultarEntrega: consultar } : {}),
}));

import { CODIGO_DA_FALHA, conferirEntregas, JANELA_ATE_MS, JANELA_DE_MS, PRAZO_DA_RODADA_MS } from "./conferir-entrega";

const ORG = "22222222-2222-4222-8222-222222222222";
const AGORA = new Date("2026-12-23T15:00:00.000Z");

interface Chamada {
  tabela: string;
  op: string;
  filtros: Record<string, unknown>;
  valores?: Record<string, unknown>;
}

function dubleDoClient(opts: { mensagens: unknown[]; paradas?: string[]; claimPerdido?: boolean; provider?: string }) {
  const chamadas: Chamada[] = [];
  const responder = (c: Chamada) => {
    if (c.tabela === "channel_sessions")
      return [{ id: "sessao-1", organization_id: ORG, provider: opts.provider ?? "chatguru", chatguru_phone_id: "fone" }];
    if (c.tabela === "organizations") return (opts.paradas ?? []).map((id) => ({ id }));
    if (c.tabela === "messages" && c.op === "select") return opts.mensagens;
    if (c.tabela === "messages" && c.op === "update") return opts.claimPerdido ? [] : [{ id: c.filtros["eq:id"] }];
    return [];
  };
  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      chamadas.push({ tabela: `rpc:${fn}`, op: "rpc", filtros: {}, valores: args });
      return Promise.resolve({ error: null });
    },
    from(tabela: string) {
      const c: Chamada = { tabela, op: "select", filtros: {} };
      chamadas.push(c);
      const filtro = (nome: string) => (col: string, a?: unknown, b?: unknown) => {
        c.filtros[`${nome}:${col}`] = b ?? a;
        return cadeia;
      };
      const cadeia = {
        select: () => cadeia,
        update: (v: Record<string, unknown>) => ((c.op = "update"), (c.valores = v), cadeia),
        insert: (v: Record<string, unknown>) => ((c.op = "insert"), (c.valores = v), cadeia),
        eq: filtro("eq"),
        neq: filtro("neq"),
        is: filtro("is"),
        in: filtro("in"),
        gt: filtro("gt"),
        lt: filtro("lt"),
        not: filtro("not"),
        order: () => cadeia,
        limit: () => cadeia,
        then: (ok: (r: unknown) => unknown) => Promise.resolve(ok({ data: responder(c), error: null })),
      };
      return cadeia;
    },
  };
  return { client: client as never, chamadas };
}

const mensagem = (id: string) => ({
  id,
  organization_id: ORG,
  conversation_id: `conversa-${id}`,
  contact_id: "contato-1",
  channel_session_id: "sessao-1",
  external_id: `ext-${id}`,
  sent_via: "ai",
  contacts: { phone_number: "+5500900000001" },
});

describe("conferirEntregas", () => {
  beforeEach(() => consultar.mockReset());

  it("falha na plataforma: a linha vira failed com o motivo, sai message.failed e um aviso só na Central", async () => {
    consultar.mockResolvedValue({ desfecho: "falhou", motivo: "File name too long", estado: "error" });
    const { client, chamadas } = dubleDoClient({ mensagens: [mensagem("m1"), mensagem("m2")] });
    const r = await conferirEntregas(client, AGORA, "req-1");
    expect(r).toEqual({ perguntadas: 2, falhas: 2, organizacoes: 1 });

    const updates = chamadas.filter((c) => c.tabela === "messages" && c.op === "update");
    expect(updates[0]?.valores).toMatchObject({
      status: "failed",
      error_code: CODIGO_DA_FALHA,
      error_message: "File name too long",
    });
    // Escopo da organização e claim: só muda quem ainda está "enviada".
    expect(updates[0]?.filtros).toMatchObject({ "eq:organization_id": ORG, "eq:status": "sent" });
    expect(chamadas.filter((c) => c.tabela === "rpc:emit_event")).toHaveLength(2);
    const avisos = chamadas.filter((c) => c.tabela === "agent_inbox_items");
    expect(avisos).toHaveLength(1);
    expect(avisos[0]?.valores).toMatchObject({ kind: "message_send_stuck", ref_id: "conversa-m1" });
  });

  it("'não sei' não muda nada: nem linha, nem evento, nem aviso", async () => {
    consultar.mockResolvedValue({ desfecho: "nao_sei", motivo: null, estado: "sent" });
    const { client, chamadas } = dubleDoClient({ mensagens: [mensagem("m1")] });
    expect((await conferirEntregas(client, AGORA, "r")).falhas).toBe(0);
    expect(chamadas.some((c) => c.op !== "select")).toBe(false);
  });

  it("entregue: só carimba delivered_at (não pergunta de novo), sem mexer no status", async () => {
    consultar.mockResolvedValue({ desfecho: "entregue", motivo: null, estado: "delivered" });
    const { client, chamadas } = dubleDoClient({ mensagens: [mensagem("m1")] });
    await conferirEntregas(client, AGORA, "r");
    const update = chamadas.find((c) => c.op === "update");
    expect(update?.valores).toEqual({ delivered_at: AGORA.toISOString() });
  });

  it("quem perdeu a corrida pela linha não emite nem avisa", async () => {
    consultar.mockResolvedValue({ desfecho: "falhou", motivo: "x", estado: "error" });
    const { client, chamadas } = dubleDoClient({ mensagens: [mensagem("m1")], claimPerdido: true });
    expect((await conferirEntregas(client, AGORA, "r")).falhas).toBe(0);
    expect(chamadas.some((c) => c.tabela === "rpc:emit_event" || c.tabela === "agent_inbox_items")).toBe(false);
  });

  it("plataforma lenta: a rodada para no prazo e ainda avisa o que já achou", async () => {
    vi.useFakeTimers({ now: AGORA, toFake: ["Date"] });
    try {
      consultar.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + PRAZO_DA_RODADA_MS + 1);
        return { desfecho: "falhou", motivo: "x", estado: "error" };
      });
      const { client, chamadas } = dubleDoClient({ mensagens: [mensagem("m1"), mensagem("m2")] });
      expect(await conferirEntregas(client, AGORA, "r")).toEqual({ perguntadas: 1, falhas: 1, organizacoes: 1 });
      expect(chamadas.filter((c) => c.tabela === "agent_inbox_items")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("busca só saída aceita, sem entrega, dentro da janela e das conexões que respondem", async () => {
    const { client, chamadas } = dubleDoClient({ mensagens: [] });
    await conferirEntregas(client, AGORA, "r");
    expect(chamadas.find((c) => c.tabela === "messages")?.filtros).toMatchObject({
      "eq:direction": "outbound",
      "eq:status": "sent",
      "is:delivered_at": null,
      "in:channel_session_id": ["sessao-1"],
      "gt:created_at": new Date(AGORA.getTime() - JANELA_ATE_MS).toISOString(),
      "lt:created_at": new Date(AGORA.getTime() - JANELA_DE_MS).toISOString(),
    });
  });

  it("canal que não sabe responder, ou organização parada: nem lê as mensagens", async () => {
    for (const opts of [{ mensagens: [mensagem("m1")], provider: "waha" }, { mensagens: [mensagem("m1")], paradas: [ORG] }]) {
      const { client, chamadas } = dubleDoClient(opts);
      expect(await conferirEntregas(client, AGORA, "r")).toEqual({ perguntadas: 0, falhas: 0, organizacoes: 0 });
      expect(chamadas.some((c) => c.tabela === "messages")).toBe(false);
    }
    expect(consultar).not.toHaveBeenCalled();
  });
});
