/**
 * PC-077 — O TEXTO FIXO E O ÁUDIO SAEM EM ETAPA "SÓ ATENDIMENTO HUMANO" QUANDO O
 * FLUXO MANUAL ESTÁ MARCADO (`envia_texto_em_etapa_so_humano`), pelos dois
 * caminhos de envio (worker e atalho do cron). Sem a marca, vale a regra de
 * `followup-fixo-respeita-etapa-so-humano.test.ts`, cujo harness este arquivo
 * reaproveita. Cabeçalho original do harness:
 *
 * O TEXTO FIXO DO FLUXO TAMBÉM NÃO SAI com o negócio numa etapa "só atendimento
 * humano" (fork, migration 9005).
 *
 * O turno da IA (resposta e follow-up escrito pela IA) passa por
 * `executarTurnoDoAgente`, e a prova dele contra o Postgres é
 * `tests/invariants/etapa-so-humano-cala-a-ia.test.ts`. O texto que o operador
 * escreveu no passo do fluxo sai por outro caminho, `sendFixedOutbound` — e é
 * esse que este arquivo prende: com a etapa marcada, nada chega à cadeia de
 * envio, a conversa passa para uma pessoa e o passo conclui `skipped`.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobRow } from "@/lib/agent-engine/queue/queue";
import { triggerConfigSchema } from "@/lib/followup/api-schemas";
import { decidirEtapaSoHumanoNoAtalho, gatilhoLiberaTextoEmEtapaSoHumano } from "@/lib/followup/etapa-so-humano-no-atalho";

const ORG = "org-1";
const CONTATO = "contact-1";
const CONVERSA = "conversa-1";
const CANAL = "canal-1";

const runBeforeSend = vi.fn(async () => ({ status: "sent", outcome: { kind: "sent" }, trace: [] }));
vi.mock("@/lib/agent-engine/guardrails/before-send", () => ({ runBeforeSend }));
vi.mock("@/lib/agent-engine/agent/human-handoff", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isLeadInHandoff: vi.fn(async () => false),
}));
const etapaQueExigeHumano = vi.fn();
const passarParaHumanoPelaEtapa = vi.fn(async () => undefined);
vi.mock("@/lib/agent-engine/agent/etapa-exige-humano", () => ({ etapaQueExigeHumano, passarParaHumanoPelaEtapa }));
vi.mock("@/lib/agent-engine/edge/crm/get-lead-context", () => ({
  getLeadContext: vi.fn(async () => ({
    ok: true,
    context: { contact: { is_blocked: false } },
    lgpd: { isAnonymized: false, isProspecting: false, legalBasis: {} },
  })),
}));

const BOUNDARY = {
  organization_id: ORG,
  contact_id: CONTATO,
  conversation_id: CONVERSA,
  service_revision: 1,
  demanda_id: null,
  demanda_revision: null,
};

const FLAGS = { texto: false as boolean | null, modelo: false as boolean | null };

function fakePool() {
  const query = vi.fn(async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
    if (sql.includes("envia_texto_em_etapa_so_humano")) return { rows: [{ liberado: FLAGS.texto }] };
    if (sql.includes("envia_modelo_em_etapa_so_humano")) return { rows: [{ liberado: FLAGS.modelo }] };
    if (sql.includes("d.fechada_em::text")) {
      return { rows: [{ ...BOUNDARY, status: "open", demanda_fechada_em: null }] };
    }
    if (sql.includes("select current_node_id, status from followup_enrollments")) {
      return { rows: [{ current_node_id: "passo", status: "active" }] };
    }
    if (/from conversations/.test(sql)) {
      return { rows: [{ id: CONVERSA, channel_session_id: CANAL, archived_at: null }] };
    }
    return { rows: [] };
  });
  return { query } as never;
}

const JOB = {
  id: "job-1",
  organization_id: ORG,
  contact_id: CONTATO,
  kind: "followup_turn",
  source_event_id: null,
  payload: {
    followup_enrollment_id: "11111111-1111-4111-8111-111111111111",
    node_id: "passo",
    purpose: "send_message",
    fixed_body: "Oi, passando para lembrar dos documentos.",
    service_boundary: BOUNDARY,
  },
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

const completeFollowupTurn = vi.fn(async () => undefined);
const deps = {
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  crmCfg: {},
  llmCfg: {},
  knobs: {},
  channel: () => ({ send: vi.fn(async () => ({ ok: true })) }),
  completeFollowupTurn,
} as never;

let criarHandler: typeof import("@/lib/agent-engine/agent/followup-turn").createFollowupTurnHandler;

beforeAll(async () => {
  ({ createFollowupTurnHandler: criarHandler } = await import("@/lib/agent-engine/agent/followup-turn"));
}, 60_000);

beforeEach(() => {
  FLAGS.texto = false;
  FLAGS.modelo = false;
  runBeforeSend.mockClear();
  etapaQueExigeHumano.mockReset();
  passarParaHumanoPelaEtapa.mockClear();
  completeFollowupTurn.mockClear();
});

const ETAPA = { negocioId: "n1", etapaId: "e1", etapaNome: "Novo" };

describe("PC-077 · worker: texto fixo em etapa só atendimento humano", () => {
  it("fluxo manual marcado: o texto vai à cadeia de envio e a conversa NÃO passa para humano", async () => {
    etapaQueExigeHumano.mockResolvedValue(ETAPA);
    FLAGS.texto = true;

    await criarHandler(deps)(JOB, fakePool(), { workerId: "w1" });

    expect(passarParaHumanoPelaEtapa).not.toHaveBeenCalled();
    expect(runBeforeSend).toHaveBeenCalledTimes(1);
  });

  it("sem a marca: comportamento de antes (não sai, passa para humano, skipped)", async () => {
    etapaQueExigeHumano.mockResolvedValue(ETAPA);

    await criarHandler(deps)(JOB, fakePool(), { workerId: "w1" });

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(passarParaHumanoPelaEtapa).toHaveBeenCalledTimes(1);
    expect(completeFollowupTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: expect.objectContaining({ kind: "skipped" }) }),
    );
  });

  it("a marca do MODELO (PC-070) não libera texto fixo", async () => {
    etapaQueExigeHumano.mockResolvedValue(ETAPA);
    FLAGS.modelo = true;

    await criarHandler(deps)(JOB, fakePool(), { workerId: "w1" });

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(passarParaHumanoPelaEtapa).toHaveBeenCalledTimes(1);
  });

  it("leitura da marca que falha (null) erra para o humano", async () => {
    etapaQueExigeHumano.mockResolvedValue(ETAPA);
    FLAGS.texto = null;

    await criarHandler(deps)(JOB, fakePool(), { workerId: "w1" });

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(passarParaHumanoPelaEtapa).toHaveBeenCalledTimes(1);
  });
});

describe("PC-077 · gatilho", () => {
  it("manual aceita a marca; outros gatilhos não", () => {
    expect(triggerConfigSchema.safeParse({ kind: "manual", envia_texto_em_etapa_so_humano: true }).success).toBe(true);
    expect(
      triggerConfigSchema.safeParse({ kind: "webhook", envia_texto_em_etapa_so_humano: true }).success,
    ).toBe(false);
  });
  it("leitura pura do gatilho", () => {
    expect(gatilhoLiberaTextoEmEtapaSoHumano({ kind: "manual", envia_texto_em_etapa_so_humano: true })).toBe(true);
    expect(gatilhoLiberaTextoEmEtapaSoHumano({ kind: "manual", envia_modelo_em_etapa_so_humano: true })).toBe(false);
    expect(gatilhoLiberaTextoEmEtapaSoHumano({ kind: "silence", envia_texto_em_etapa_so_humano: true })).toBe(false);
    expect(gatilhoLiberaTextoEmEtapaSoHumano(null)).toBe(false);
  });
});

/** Admin mínimo do atalho: respostas por tabela. `erro` simula falha de leitura. */
function adminDoAtalho(resp: {
  negocios?: unknown[] | null;
  inscricao?: unknown;
  fluxo?: unknown;
  erro?: string;
}) {
  const make = (tabela: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: () =>
        Promise.resolve(
          resp.erro === tabela
            ? { data: null, error: { message: "boom" } }
            : { data: tabela === "followup_enrollments" ? resp.inscricao : resp.fluxo, error: null },
        ),
      then: (r: (v: unknown) => unknown) =>
        Promise.resolve(
          resp.erro === tabela ? { data: null, error: { message: "boom" } } : { data: resp.negocios ?? [], error: null },
        ).then(r),
    };
    return chain;
  };
  return { from: (t: string) => make(t) } as never;
}

describe("PC-077 · atalho do cron decide como o worker", () => {
  const soHumano = [{ id: "n1", crm_stages: { requires_human: true, is_archived: false } }];

  it("sem etapa marcada: segue", async () => {
    expect(
      await decidirEtapaSoHumanoNoAtalho(adminDoAtalho({ negocios: [{ id: "n1", crm_stages: { requires_human: false } }] }), ORG, CONTATO, "enr"),
    ).toBe("segue");
  });
  it("etapa marcada + fluxo manual marcado: segue", async () => {
    const admin = adminDoAtalho({
      negocios: soHumano,
      inscricao: { pointer_id: "p1" },
      fluxo: { trigger_config: { kind: "manual", envia_texto_em_etapa_so_humano: true } },
    });
    expect(await decidirEtapaSoHumanoNoAtalho(admin, ORG, CONTATO, "enr")).toBe("segue");
  });
  it("etapa marcada + fluxo sem a marca: deixa para o worker (que passa para humano)", async () => {
    const admin = adminDoAtalho({
      negocios: soHumano,
      inscricao: { pointer_id: "p1" },
      fluxo: { trigger_config: { kind: "manual", envia_modelo_em_etapa_so_humano: true } },
    });
    expect(await decidirEtapaSoHumanoNoAtalho(admin, ORG, CONTATO, "enr")).toBe("deixa_para_o_worker");
  });
  it("etapa arquivada não conta", async () => {
    const admin = adminDoAtalho({ negocios: [{ id: "n1", crm_stages: { requires_human: true, is_archived: true } }] });
    expect(await decidirEtapaSoHumanoNoAtalho(admin, ORG, CONTATO, "enr")).toBe("segue");
  });
  it("falha de leitura erra para o humano", async () => {
    expect(await decidirEtapaSoHumanoNoAtalho(adminDoAtalho({ erro: "crm_leads" }), ORG, CONTATO, "enr")).toBe("deixa_para_o_worker");
    const admin = adminDoAtalho({ negocios: soHumano, inscricao: { pointer_id: "p1" }, erro: "followup_flow_pointers" });
    expect(await decidirEtapaSoHumanoNoAtalho(admin, ORG, CONTATO, "enr")).toBe("deixa_para_o_worker");
  });
});
