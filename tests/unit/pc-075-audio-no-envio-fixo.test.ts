/**
 * PC-075 — o ÁUDIO DE VOZ do passo do fluxo pelo caminho do WORKER (`sendFixedOutbound`).
 *
 * Mede o que o caminho faz, não a função pura: a cadeia dublada emenda o corpo
 * (como o modo 'inject' do aviso faz) e o teste pergunta o que chegou ao CANAL.
 *
 * Sabotagem prevista: trocar `corpoQueSaiComAMidia(finalBody, midia)` por
 * `finalBody` em `followup-turn.ts` deixa vermelho o 1º caso (o aviso e o texto
 * iriam como legenda da nota de voz); tirar o `disclosureMode: 'veto'` do áudio
 * deixa vermelho o 2º.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobRow } from "@/lib/agent-engine/queue/queue";

// O parâmetro é DECLARADO para que `mock.calls[0][0]` exista para o typechecker:
// sem ele o vitest infere a tupla vazia e o `pnpm typecheck` reprova o arquivo.
// `outcome` com `kind`, e não `{}`: a cadeia real SEMPRE devolve um desfecho
// nomeado, e quem chama passou a decidir por ele (`sent`/`deferred`/`skipped`).
// Um dublê sem `kind` fazia o chamador cair fora do switch e devolver
// `undefined` — um estado que a produção não tem, e que mascarava justamente o
// desfecho que este teste não exercita.
// A cadeia dublada simula o modo 'inject' do aviso: cola o aviso no corpo e chama
// o `send` do chamador com o corpo emendado — é aí que o áudio tem de jogá-lo fora.
const runBeforeSend = vi.fn(async (args: Record<string, unknown>) => {
  const send = args.send as (corpo: string) => Promise<unknown>;
  await send(`AVISO\n\n${String(args.body)}`);
  return { status: "sent", outcome: { kind: "sent" }, trace: [] };
});
vi.mock("@/lib/agent-engine/guardrails/before-send", () => ({ runBeforeSend }));

vi.mock("@/lib/agent-engine/agent/human-handoff", () => ({
  isLeadInHandoff: vi.fn(async () => false),
}));

vi.mock("@/lib/agent-engine/edge/crm/get-lead-context", () => ({
  getLeadContext: vi.fn(async () => ({
    ok: true,
    context: { contact: { is_blocked: false } },
    lgpd: { isAnonymized: false, isProspecting: false, legalBasis: {} },
  })),
}));

vi.mock("@/lib/agent-engine/agent/reentry-template", () => ({
  loadReentryTemplate: vi.fn(async () => ({ variants: ["oi, tudo bem?"] })),
  pickReentryVariant: vi.fn(() => "oi, tudo bem?"),
}));

vi.mock("@/lib/agent-engine/edge/crm/send-message", () => ({
  applySendOutcome: vi.fn(async () => undefined),
}));

const ORG = "org-1";
const LEAD = "lead-1";
const CONVERSA = "conversa-1";
const CANAL = "canal-1";

const boundary = { organization_id: ORG, contact_id: LEAD, conversation_id: CONVERSA, service_revision: 1, demanda_id: null, demanda_revision: null };

function job(payload: Record<string, unknown>): JobRow {
  return {
    id: "job-1",
    organization_id: ORG,
    contact_id: LEAD,
    kind: "followup_turn",
    source_event_id: null,
    payload: { ...payload, service_boundary: boundary },
    status: "running",
    priority: 0,
    run_after: new Date(),
    attempts: 1,
    max_attempts: 3,
    last_error: null,
    locked_by: "w1",
    locked_at: new Date(),
    created_at: new Date(),
  } as JobRow;
}

/** Pool mínimo: resolve a conversa e devolve a escolha da organização. */
function fakePool(camadaDaOrg: boolean) {
  const query = vi.fn(async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
    if (sql.includes("d.fechada_em::text")) return { rows: [{ ...boundary, status: "open", demanda_fechada_em: null }] };
    if (/from org_guardrail_layers/.test(sql)) {
      return { rows: [{ layer: "promessa_semantica", enabled: camadaDaOrg }] };
    }
    // A régua da janela de 24 h (`janelaFechada`): sem linha = canal sem janela.
    if (sql.includes("from channel_sessions s")) return { rows: [] };
    if (/from conversations/.test(sql)) {
      return { rows: [{ id: CONVERSA, channel_session_id: CANAL, archived_at: null }] };
    }
    // A inscrição viva que o handler consulta ANTES do envio (guard da #1913).
    if (sql.includes("select current_node_id, status from followup_enrollments")) {
      return { rows: [{ current_node_id: "node-1", status: "active" }] };
    }
    return { rows: [] };
  });
  return { pool: { query } as never, query };
}

const ctx = { workerId: "w1" };

const canalSend = vi.fn(async (_input: Record<string, unknown>) => ({ kind: "sent" }));

function deps() {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    crmCfg: {},
    llmCfg: {},
    // O knob do AMBIENTE fica DESLIGADO: se o teste ficar verde, foi a escolha
    // da organização que chegou até a cadeia, e não o default do worker.
    knobs: { promiseSemantic: { enabled: false } },
    channel: () => ({ send: canalSend }),
    completeFollowupTurn: vi.fn(async () => undefined),
  } as never;
}

let criarHandler: typeof import("@/lib/agent-engine/agent/followup-turn").createFollowupTurnHandler;

beforeAll(async () => {
  ({ createFollowupTurnHandler: criarHandler } = await import("@/lib/agent-engine/agent/followup-turn"));
}, 60_000);

beforeEach(() => {
  runBeforeSend.mockClear();
  canalSend.mockClear();
});

function passo(media: string) {
  return job({
    followup_enrollment_id: "11111111-1111-4111-8111-111111111111",
    node_id: "node-1",
    purpose: "send_message",
    fixed_body: "(áudio de apresentação)",
    fixed_media_url: media,
  });
}

describe("PC-075 · áudio no passo do fluxo, caminho do worker", () => {
  it("⭐ áudio .ogg: chega ao canal como `audio`, com a URL e corpo VAZIO (nem texto, nem aviso)", async () => {
    const { pool } = fakePool(false);
    await criarHandler(deps())(passo("https://cdn.exemplo/voz.ogg"), pool, ctx);

    expect(canalSend).toHaveBeenCalledTimes(1);
    const enviado = canalSend.mock.calls[0]![0];
    expect(enviado.body).toBe("");
    expect(enviado.media).toEqual({ url: "https://cdn.exemplo/voz.ogg", mime: "audio/ogg", type: "audio" });
  });

  it("⭐ áudio: o aviso de assistente vira 'veto' — o passo nunca sai sem se apresentar", async () => {
    const { pool } = fakePool(false);
    await criarHandler(deps())(passo("https://cdn.exemplo/voz.ogg"), pool, ctx);

    expect(runBeforeSend.mock.calls[0]![0].disclosureMode).toBe("veto");
  });

  it("controle: imagem segue com a legenda emendada e sem forçar o modo do aviso", async () => {
    const { pool } = fakePool(false);
    await criarHandler(deps())(passo("https://cdn.exemplo/oferta.png"), pool, ctx);

    const enviado = canalSend.mock.calls[0]![0];
    expect(enviado.body).toBe("AVISO\n\n(áudio de apresentação)");
    expect(enviado.media).toMatchObject({ type: "image" });
    expect(runBeforeSend.mock.calls[0]![0]).not.toHaveProperty("disclosureMode");
  });
});
