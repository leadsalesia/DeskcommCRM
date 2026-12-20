import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PC-090 — áudio pronto no LUGAR do texto. O envio e a busca da fala são
 * dublês: aqui se prova o que o adapter decide mandar, não o canal.
 */

const envios: Array<Record<string, unknown>> = [];
let resultados: Array<{ kind: string }> = [];
let audio: { seq: number; storagePath: string; mime: string; soAudio: boolean } | null = null;

vi.mock("@/lib/agent-engine/edge/crm/send-message", () => ({
  sendTurnMessage: vi.fn(async (_db: unknown, _cfg: unknown, input: Record<string, unknown>) => {
    envios.push(input);
    const r = resultados.shift() ?? { kind: "sent" };
    return { ...r, idempotencyKey: `k${envios.length}`, crmMessageId: `m${envios.length}` };
  }),
  SendToolError: class SendToolError extends Error {},
}));

vi.mock("@/lib/voz/no-turno", () => ({
  JOBS_COM_AUDIO_PRONTO: ["inbound_turn", "case_reply_turn"],
  audioAntesDaBolha: vi.fn(async () => audio),
}));

const { WahaChannelAdapter } = await import("@/lib/agent-engine/edge/channel/waha-adapter");

const ORG = "11111111-1111-4111-8111-111111111111";
const CONVERSA = "22222222-2222-4222-8222-222222222222";
const bolha = {
  tenantId: ORG,
  leadId: null,
  jobId: "33333333-3333-4333-8333-333333333333",
  seq: 2,
  conversationId: CONVERSA,
  body: "Prazer em falar com você, Ana! Como foi o seu processo até aqui?",
};
const fala = { seq: 1002, storagePath: `${ORG}/${CONVERSA}/x.ogg`, mime: "audio/ogg;codecs=opus" };

function adapter(kind = "inbound_turn") {
  const db = { query: vi.fn(async () => ({ rows: [{ kind }] })) };
  return new WahaChannelAdapter(db as never, { supabase: {} } as never);
}

beforeEach(() => {
  envios.length = 0;
  resultados = [];
  audio = null;
});

describe("PC-090 — só o áudio", () => {
  it("a própria bolha vira a nota de voz: mesmo seq, mesmo corpo (só no CRM) e nenhum texto ao lead", async () => {
    audio = { ...fala, soAudio: true };
    const r = await adapter().send(bolha);
    expect(r.kind).toBe("sent");
    expect(envios).toHaveLength(1);
    expect(envios[0]).toMatchObject({
      seq: 2,
      body: bolha.body,
      media: { storagePath: fala.storagePath, mime: fala.mime, type: "audio", legendaSoNoCrm: true },
    });
  });

  it("se a nota de voz falhar, a mesma bolha sai em texto", async () => {
    audio = { ...fala, soAudio: true };
    resultados = [{ kind: "failed" }, { kind: "sent" }];
    const r = await adapter().send(bolha);
    expect(r.kind).toBe("sent");
    expect(envios).toHaveLength(2);
    expect(envios[1]).toMatchObject({ seq: 2, body: bolha.body });
    expect(envios[1]!.media).toBeUndefined();
  });

  it("bloqueio e fila do áudio valem para a bolha: o texto não sai por cima", async () => {
    audio = { ...fala, soAudio: true };
    resultados = [{ kind: "queued" }];
    expect((await adapter().send(bolha)).kind).toBe("queued");
    expect(envios).toHaveLength(1);
  });

  it("chave desligada: o áudio sai antes (seq próprio, sem corpo) e o texto depois, como no PC-084", async () => {
    audio = { ...fala, soAudio: false };
    await adapter().send(bolha);
    expect(envios).toHaveLength(2);
    expect(envios[0]).toMatchObject({ seq: 1002, body: "", media: { type: "audio" } });
    expect((envios[0]!.media as Record<string, unknown>).legendaSoNoCrm).toBeUndefined();
    expect(envios[1]).toMatchObject({ seq: 2, body: bolha.body });
    expect(envios[1]!.media).toBeUndefined();
  }, 10_000);

  it("fora do turno de atendimento a bolha sai só em texto", async () => {
    audio = { ...fala, soAudio: true };
    await adapter("followup_turn").send(bolha);
    expect(envios).toHaveLength(1);
    expect(envios[0]!.media).toBeUndefined();
  });

  it("sem fala gravada, só o texto", async () => {
    await adapter().send(bolha);
    expect(envios).toHaveLength(1);
    expect(envios[0]!.media).toBeUndefined();
  });
});

describe("PC-090 — o resto do sistema lê a nota de voz como bolha de texto", () => {
  it("o texto que foi ao canal: a fala só no CRM não conta", async () => {
    const { textoQueFoiAoCanal } = await import("@/lib/voz/legenda");
    expect(textoQueFoiAoCanal({ type: "audio", body: "Oi Ana!", metadata: { legenda_so_no_crm: true } })).toBeNull();
    expect(textoQueFoiAoCanal({ type: "text", body: "Oi Ana!", metadata: null })).toBe("Oi Ana!");
    expect(textoQueFoiAoCanal({ type: "image", body: "foto", metadata: { legenda_so_no_crm: true } })).toBe("foto");
  });

  it("o reenvio do mesmo texto aceita a nota de voz marcada e recusa áudio comum", async () => {
    const { eTextoSimples } = await import("@/lib/agent-engine/agent/reenvio-do-mesmo-texto");
    const base = { seq: 1, status: "failed", msg_status: "failed", body: "Oi Ana!", template_name: null, media_url: null };
    expect(eTextoSimples({ ...base, type: "audio", so_no_crm: true })).toBe(true);
    expect(eTextoSimples({ ...base, type: "audio", so_no_crm: false })).toBe(false);
    expect(eTextoSimples({ ...base, type: "text" })).toBe(true);
  });
});

