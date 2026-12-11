import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import { enrollFollowupFlow } from "./enroll";
import { flowGraphSchema } from "./graph-schema";
import { PROVIDERS_DE_MENSAGEM } from "@/lib/channels/capabilities";

const CANAL_DE_MENSAGEM = PROVIDERS_DE_MENSAGEM[0];

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));

const ORG = "22222222-2222-4222-8222-222222222222";
const POINTER = "33333333-3333-4333-8333-333333333333";
const CONTACT = "44444444-4444-4444-8444-444444444444";
const VERSION = "55555555-5555-4555-8555-555555555555";

const GRAPH = flowGraphSchema.parse({
  nodes: [
    { id: "t1", type: "trigger", label: "t1", position: { x: 0, y: 0 }, config: {} },
    { id: "e1", type: "end", label: "e1", position: { x: 0, y: 0 }, config: { outcome: "exhausted" } },
  ],
  edges: [{ id: "edge1", source: "t1", target: "e1", priority: 0, condition: { type: "always" } }],
});

type Row = Record<string, unknown>;

function fakeDb(pointer: Row, sessoes: Row[] = [], rpcCalls: Array<Record<string, unknown>> = []) {
  const tables: Record<string, Row[]> = {
    channel_sessions: sessoes,
    followup_flow_pointers: [pointer],
    contacts: [{ id: CONTACT, organization_id: ORG }],
    followup_flow_versions: [{ id: VERSION, organization_id: ORG, graph: GRAPH }],
    followup_enrollments: [],
    ai_agents: [],
    ai_agent_versions: [],
  };
  return {
    rpc: async (_fn: string, args: Record<string, unknown>) => (rpcCalls.push(args), { data: { organization_id: ORG, contact_id: CONTACT, conversation_id: "conv-1", service_revision: 1, demanda_id: null, demanda_revision: null, status: "open", demanda_fechada_em: null }, error: null }),
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      let mode: "select" | "insert" = "select";
      let payload: Row | undefined;
      const b = {
        select() {
          return b;
        },
        insert(obj: Row) {
          mode = "insert";
          payload = obj;
          expect(obj).not.toHaveProperty("next_eval_at");
          return b;
        },
        eq(col: string, val: unknown) {
          filters.push([col, val]);
          return b;
        },
        async maybeSingle() {
          const list = tables[table]!.filter((row) => filters.every(([k, v]) => row[k] === v));
          return { data: list[0] ?? null, error: null };
        },
        async single() {
          if (mode === "insert") {
            const row = { id: randomUUID(), ...payload };
            tables[table]!.push(row);
            return { data: row, error: null };
          }
          const list = tables[table]!.filter((row) => filters.every(([k, v]) => row[k] === v));
          return { data: list[0] ?? null, error: null };
        },
      };
      return b;
    },
  };
}

describe("enrollFollowupFlow", () => {
  it("inscreve contato em fluxo ativo publicado", async () => {
    const db = fakeDb({
      id: POINTER,
      organization_id: ORG,
      status: "active",
      active_version_id: VERSION,
    });
    const result = await enrollFollowupFlow(db as never, {
      organizationId: ORG,
      pointerId: POINTER,
      contactId: CONTACT,
      actorUserId: null,
      requestId: "r1",
    });
    expect(result.ok).toBe(true);
  });

  it("recusa fluxo que não está publicado", async () => {
    const db = fakeDb({
      id: POINTER,
      organization_id: ORG,
      status: "draft",
      active_version_id: null,
    });
    const result = await enrollFollowupFlow(db as never, {
      organizationId: ORG,
      pointerId: POINTER,
      contactId: CONTACT,
      actorUserId: null,
      requestId: "r1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("flow_not_active");
  });

  it("recusa roteiro de atendimento — ele começa na conversa, não por inscrição", async () => {
    const db = fakeDb({
      id: POINTER,
      organization_id: ORG,
      status: "active",
      active_version_id: VERSION,
      surface: "atendimento",
    });
    const result = await enrollFollowupFlow(db as never, {
      organizationId: ORG,
      pointerId: POINTER,
      contactId: CONTACT,
      actorUserId: null,
      requestId: "r1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("flow_not_enrollable");
  });

  describe("PC-075 — número escolhido na inscrição", () => {
    const NUMERO = "66666666-6666-4666-8666-666666666666";
    const ATIVO = { id: POINTER, organization_id: ORG, status: "active", active_version_id: VERSION };

    it("abre a conversa NO número escolhido (passa a sessão ao banco)", async () => {
      const chamadas: Array<Record<string, unknown>> = [];
      const db = fakeDb(ATIVO, [{ id: NUMERO, organization_id: ORG, provider: CANAL_DE_MENSAGEM, archived_at: null }], chamadas);
      const r = await enrollFollowupFlow(db as never, {
        organizationId: ORG, pointerId: POINTER, contactId: CONTACT, channelSessionId: NUMERO, actorUserId: null, requestId: "r1",
      });
      expect(r.ok).toBe(true);
      expect(chamadas[0]).toMatchObject({ p_org: ORG, p_contact: CONTACT, p_session: NUMERO });
    });

    it("sem número escolhido, o banco decide como antes (nenhuma sessão enviada)", async () => {
      const chamadas: Array<Record<string, unknown>> = [];
      const db = fakeDb(ATIVO, [], chamadas);
      const r = await enrollFollowupFlow(db as never, {
        organizationId: ORG, pointerId: POINTER, contactId: CONTACT, actorUserId: null, requestId: "r1",
      });
      expect(r.ok).toBe(true);
      expect(chamadas[0]).not.toHaveProperty("p_session");
    });

    it.each([
      ["de outra organização", { id: NUMERO, organization_id: "99999999-9999-4999-8999-999999999999", provider: CANAL_DE_MENSAGEM, archived_at: null }],
      ["arquivado", { id: NUMERO, organization_id: ORG, provider: CANAL_DE_MENSAGEM, archived_at: "2026-12-01T00:00:00Z" }],
      ["linha de voz (não manda mensagem)", { id: NUMERO, organization_id: ORG, provider: "voz-inexistente", archived_at: null }],
    ])("recusa número %s sem abrir conversa", async (_nome, sessao) => {
      const chamadas: Array<Record<string, unknown>> = [];
      const db = fakeDb(ATIVO, [sessao], chamadas);
      const r = await enrollFollowupFlow(db as never, {
        organizationId: ORG, pointerId: POINTER, contactId: CONTACT, channelSessionId: NUMERO, actorUserId: null, requestId: "r1",
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(404);
      expect(chamadas).toHaveLength(0);
    });
  });
});
