/**
 * A MENSAGEM SÓ REGISTRADA NÃO ACIONA NADA.
 *
 * Quem já é atendido pela equipe em outra plataforma entra no CRM pelo endereço
 * `?modo=registro`: a linha existe para o histórico e as métricas. Gravá-la já
 * emite `message.received`, e esse evento tem consumidor que responde, inscreve
 * em follow-up, dispara automação, gasta crédito e toca o celular de gente. O
 * corte é um só, no distribuidor, e o padrão é o seguro: consumidor novo não
 * roda para ela sem dizer que roda.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  dispatchEvent,
  getRegisteredHandlers,
  registerHandler,
  type EventRow,
} from "@/lib/event-log/dispatcher";
import { drainEventLog } from "@/lib/event-log/drain";
import { ensureHandlersRegistered } from "@/lib/event-log/register-handlers";
import {
  applyReactivityEvent,
  type LiveEnrollmentRef,
  type ReactivityAdminClient,
} from "@/lib/followup/reactivity";

const ORG = "11111111-1111-4111-8111-111111111111";
const MSG = "22222222-2222-4222-8222-222222222222";
const CONTATO = "33333333-3333-4333-8333-333333333333";
const PREFIXO = "teste-so-registro";

const comum = vi.fn(async () => ({ consumer_key: `${PREFIXO}-comum`, status: "ok" as const }));
const desfaz = vi.fn(async () => ({ consumer_key: `${PREFIXO}-desfaz`, status: "ok" as const }));

function evento(over: Partial<EventRow> = {}): EventRow {
  return {
    id: "ev-1",
    organization_id: ORG,
    event_type: "message.received",
    entity_kind: "message",
    entity_id: MSG,
    payload: { message_id: MSG, contact_id: CONTATO },
    metadata: {},
    consumed_by: [],
    attempts: 0,
    created_at: "2026-12-01T12:00:00.000Z",
    ...over,
  };
}

const SO_ESTES = [`${PREFIXO}-comum`, `${PREFIXO}-desfaz`];

beforeEach(() => {
  comum.mockClear();
  desfaz.mockClear();
});

describe("quem declara que roda", () => {
  it("em produção, só quem desfaz (follow-up) e quem só conta (campanha)", () => {
    ensureHandlersRegistered();
    const rodam = getRegisteredHandlers()
      .filter((h) => !h.key.startsWith(PREFIXO) && h.naMensagemSoRegistrada === "roda")
      .map((h) => h.key)
      .sort();
    expect(rodam).toEqual(["campanha-resposta.v1", "followup-reactivity.v1"]);
  });
});

describe("o distribuidor", () => {
  beforeEach(() => {
    registerHandler({
      key: SO_ESTES[0]!,
      events: ["message.received"],
      naOrgParada: "roda",
      handle: comum,
    });
    registerHandler({
      key: SO_ESTES[1]!,
      events: ["message.received"],
      naOrgParada: "roda",
      naMensagemSoRegistrada: "roda",
      handle: desfaz,
    });
  });

  it("pula quem não declarou, e o pulo conta como consumido", async () => {
    const r = await dispatchEvent(evento({ metadata: { so_registro: true } }), {
      orgParada: false,
      soHandlers: SO_ESTES,
    });
    expect(comum).not.toHaveBeenCalled();
    expect(desfaz).toHaveBeenCalledOnce();
    expect(r).toContainEqual({
      consumer_key: SO_ESTES[0],
      status: "skipped",
      detail: "so_registro",
    });
  });

  it("controle: a mensagem comum chega a todos", async () => {
    await dispatchEvent(evento(), { orgParada: false, soHandlers: SO_ESTES });
    expect(comum).toHaveBeenCalledOnce();
    expect(desfaz).toHaveBeenCalledOnce();
  });
});

describe("o dreno lê a marca na mensagem", () => {
  type Filtro = [string, unknown];

  function banco(marcadas: string[] | { erro: string }) {
    const filtros: Filtro[] = [];
    let reclamou = 0;
    const from = (tabela: string) => {
      let update = false;
      let presos = false;
      const q: Record<string, unknown> = {
        select: () => q,
        update: (p: Record<string, unknown>) => {
          update = true;
          if (p.status === "processing") reclamou += 1;
          return q;
        },
        eq: (c: string, v: unknown) => {
          if (c === "status" && v === "processing") presos = true;
          if (tabela === "messages") filtros.push([c, v]);
          return q;
        },
        in: (c: string, v: unknown) => {
          if (tabela === "messages") filtros.push([c, v]);
          return q;
        },
        lt: () => q,
        or: () => q,
        order: () => q,
        limit: () => q,
        then: (ok: (r: unknown) => unknown) => {
          if (update) return ok({ data: [{ id: "ev-1" }], error: null });
          if (tabela === "organizations")
            return ok({ data: [{ id: ORG, status: "active" }], error: null });
          if (tabela === "messages") {
            return ok(
              Array.isArray(marcadas)
                ? { data: marcadas.map((id) => ({ id })), error: null }
                : { data: null, error: { message: marcadas.erro } },
            );
          }
          return ok({ data: presos ? [] : [evento()], error: null });
        },
      };
      return q;
    };
    return { admin: { from } as never, filtros, reclamou: () => reclamou };
  }

  const escopo = { organizationId: ORG, handlers: SO_ESTES };

  it("mensagem marcada: ninguém além de quem desfaz é chamado, e a consulta leva a organização", async () => {
    const b = banco([MSG]);
    await drainEventLog(b.admin, { escopo });
    expect(comum).not.toHaveBeenCalled();
    expect(desfaz).toHaveBeenCalledOnce();
    expect(b.filtros).toEqual([
      ["organization_id", [ORG]],
      ["id", [MSG]],
      ["metadata->>so_registro", "true"],
    ]);
  });

  it("controle: mensagem sem a marca aciona os dois", async () => {
    await drainEventLog(banco([]).admin, { escopo });
    expect(comum).toHaveBeenCalledOnce();
    expect(desfaz).toHaveBeenCalledOnce();
  });

  it("sem conseguir ler a marca, o lote espera: nenhum evento é reclamado", async () => {
    const b = banco({ erro: "fora do ar" });
    await drainEventLog(b.admin, { escopo });
    expect(b.reclamou()).toBe(0);
    expect(comum).not.toHaveBeenCalled();
  });
});

describe("o follow-up vivo de quem a equipe atende", () => {
  function inscricao(status: LiveEnrollmentRef["status"]): LiveEnrollmentRef {
    return {
      id: `enr-${status}`,
      status,
      current_node_id: "w1",
      steps_taken: 1,
      pointer_id: "ptr-1",
      handoff_policy: "allow",
      trigger_config: { kind: "manual", cancel_on_reply: false },
    };
  }

  async function reagir(metadata: Record<string, unknown>) {
    const patches: Array<Record<string, unknown>> = [];
    const db: ReactivityAdminClient = {
      loadConversationContactId: async () => CONTATO,
      loadContactBlocked: async () => false,
      loadLiveEnrollmentsForContact: async () => [
        inscricao("active"),
        inscricao("waiting_reply"),
        inscricao("dormente"),
        inscricao("paused_handoff"),
      ],
      insertEnrollmentEvent: async () => ({ inserted: true }),
      updateEnrollment: async (_id, _org, patch) => {
        patches.push(patch as Record<string, unknown>);
      },
      agoraNoBanco: async () => "2026-12-01T12:00:00.000Z",
    };
    await applyReactivityEvent(
      db,
      () => new Date("2026-12-01T12:00:00.000Z"),
      evento({ metadata }),
    );
    return patches;
  }

  it("é cancelado inteiro, a espera longa e a pausada inclusive", async () => {
    const patches = await reagir({ so_registro: true });
    expect(patches.map((p) => p.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
  });

  it("controle: a mensagem comum acorda o próximo passo, como sempre", async () => {
    const patches = await reagir({});
    expect(patches).toEqual([
      { next_eval_at: "2026-12-01T12:00:00.000Z" },
      { next_eval_at: "2026-12-01T12:00:00.000Z" },
    ]);
  });
});
