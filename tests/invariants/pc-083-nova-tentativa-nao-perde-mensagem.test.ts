import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";

import type * as InboundTurn from "@/lib/agent-engine/agent/inbound-turn";
import type * as SeqDaNovaTentativa from "@/lib/agent-engine/edge/crm/seq-da-nova-tentativa";
import type * as Providers from "@/lib/agent-engine/edge/llm/providers";
import type * as Queue from "@/lib/agent-engine/queue/queue";
import type * as ObsLogger from "@/lib/agent-engine/obs/logger";

/**
 * PC-083 — o mesmo job rodando de novo não perde a mensagem nova do turno.
 *
 * O caso medido (17/12/2026): a 1ª execução mandou "para quando você pretende
 * fazer?" (livro: seq 1, accepted) e travou; a fila rodou o job de novo, a 2ª
 * execução leu a resposta nova do lead e escreveu a pergunta seguinte — com o
 * seq 1, que o livro devolveu `already_sent` sem chamar o canal.
 *
 * Dois blocos, contra o Postgres do baseline:
 *   1. a LEITURA (`lerSaidasAnterioresDoJob`): o que conta como "já saiu" e
 *      quando o lead escreveu depois;
 *   2. a PORTA: o handler real de `inbound_turn` manda a mensagem nova com o seq
 *      seguinte quando o lead escreveu depois, e mantém o seq 1 (a colisão que
 *      suprime a fala repetida) quando não escreveu.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://placeholder.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "placeholder-anon";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "placeholder-service";

const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 2,
});

const ORG = "ddd83000-0000-4000-8000-000000000001";
const CONTACT = "ddd83000-0000-4000-8000-000000000002";
const SESSION = "ddd83000-0000-4000-8000-000000000003";
const CONV = "ddd83000-0000-4000-8000-000000000004";

type Modules = {
  createInboundTurnHandler: typeof InboundTurn.createInboundTurnHandler;
  seq: typeof SeqDaNovaTentativa;
  queue: typeof Queue;
  createLogger: typeof ObsLogger.createLogger;
  createFakeRegistry: typeof Providers.createFakeRegistry;
};
let m: Modules;

/** `seq` de cada envio que o turno pediu ao canal, em ordem. */
let seqsEnviados: number[] = [];

const haSegundos = (s: number): string => new Date(Date.now() - s * 1000).toISOString();

async function mensagem(opts: {
  direcao: "inbound" | "outbound";
  em: string;
  status?: string;
  id?: string;
  texto?: string;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  await pool.query(
    `insert into messages (id, organization_id, conversation_id, channel_session_id, contact_id,
       type, direction, status, body, sent_via, sent_at, created_at)
     values ($1,$2,$3,$4,$5,'text',$6,$7,$8,$9,$10,$10)`,
    [
      id,
      ORG,
      CONV,
      SESSION,
      CONTACT,
      opts.direcao,
      opts.status ?? (opts.direcao === "inbound" ? "delivered" : "sent"),
      opts.texto ?? (opts.direcao === "inbound" ? "mensagem do lead" : "E para quando você pretende fazer?"),
      opts.direcao === "inbound" ? "external_device" : "ai",
      opts.em,
    ],
  );
  return id;
}

async function linhaDoLivro(jobId: string, seq: number, status: string, em: string, opts: { id?: string; msg?: string } = {}) {
  await pool.query(
    `insert into send_ledger (id, organization_id, contact_id, job_id, seq, body_hash, status, crm_message_id, created_at)
     values (coalesce($1::uuid, gen_random_uuid()),$2,$3,$4,$5,'h',$6,$7,$8)`,
    [opts.id ?? null, ORG, CONTACT, jobId, seq, status, opts.msg ?? null, em],
  );
}

async function jobPendente(inboundId: string, tentativasJaGastas: number): Promise<string> {
  const { job } = await m.queue.enqueueJob(pool, ORG, {
    kind: "inbound_turn",
    leadId: CONTACT,
    payload: {
      conversation_id: CONV,
      contact_id: CONTACT,
      channel_session_id: SESSION,
      inbound_message_id: inboundId,
      crm_event_id: crypto.randomUUID(),
    },
    maxAttempts: 5,
  });
  await pool.query("update job_queue set attempts = $2 where id = $1", [job.id, tentativasJaGastas]);
  return job.id;
}

const USO = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Modelo falso: manda UMA mensagem e depois fecha o turno. */
function modeloQueMandaUma(corpo: string) {
  return async (options: { prompt?: unknown; tools?: unknown[] }) => {
    const jaMandou = ((options.prompt ?? []) as Array<{ role?: string; content?: unknown }>)
      .filter((p) => p.role === "tool")
      .flatMap((p) => (Array.isArray(p.content) ? (p.content as Array<Record<string, unknown>>) : []))
      .some((r) => r.toolName === "send_message");
    if (options.tools?.length && !jaMandou) {
      return {
        content: [
          {
            type: "tool-call" as const,
            toolCallId: "c1",
            toolName: "send_message",
            input: JSON.stringify({ body: corpo }),
          },
        ],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: USO,
        warnings: [],
      };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ commitments: [], objections: [], next_action: null, rolling_summary: "t" }),
        },
      ],
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: USO,
      warnings: [],
    };
  };
}

async function rodaOJob(jobId: string, corpo: string): Promise<void> {
  const [claimed] = await m.queue.claimJobs(pool, { workerId: "pc083", maxConcurrency: 1 });
  expect(claimed?.id).toBe(jobId);
  const handler = m.createInboundTurnHandler({
    crmCfg: { supabase: {} as never },
    llmCfg: { anthropicApiKey: "fake" } as never,
    knobs: {
      historyLimit: 10,
      maxContextTokens: 1000,
      notesIndexMaxTokens: 500,
      maxSteps: 12,
      queuedRetryDelayMs: 1000,
      respostaObsoletaTetoMs: 0,
      breaker: {
        exactFailureWarn: 2,
        exactFailureBlock: 5,
        sameToolFailureWarn: 3,
        sameToolFailureHalt: 8,
        noProgressWarn: 3,
        noProgressBlock: 5,
      },
    },
    log: m.createLogger(),
    registry: m.createFakeRegistry(modeloQueMandaUma(corpo) as never),
    channel: () =>
      ({
        channel: "captura",
        send: async (input: { seq: number }) => {
          seqsEnviados.push(input.seq);
          return { kind: "sent" as const, idempotencyKey: `k${input.seq}`, messageId: crypto.randomUUID() };
        },
        sessionHealth: async () => ({ healthy: true, status: "WORKING" }),
        capabilities: () => ({ freeform: true, media: true, audio: true }),
        costPerMessage: () => ({ currency: "BRL", cents: 0 }),
      }) as never,
    // Dentro da janela anti-ban (7h-22h BRT), como os vizinhos.
    clock: () => new Date("2026-07-28T18:00:00Z"),
    sleep: async () => {},
  });
  await handler(claimed!, pool, { workerId: "pc083" });
  await m.queue.completeJob(pool, claimed!.id, "pc083");
}

beforeAll(async () => {
  m = {
    createInboundTurnHandler: (await import("@/lib/agent-engine/agent/inbound-turn")).createInboundTurnHandler,
    seq: await import("@/lib/agent-engine/edge/crm/seq-da-nova-tentativa"),
    queue: await import("@/lib/agent-engine/queue/queue"),
    createLogger: (await import("@/lib/agent-engine/obs/logger")).createLogger,
    createFakeRegistry: (await import("@/lib/agent-engine/edge/llm/providers")).createFakeRegistry,
  };
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name)
     values ($1,'pc-083-nova-tentativa','PC-083','PC-083') on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
     values ($1,$2,'pc-083-session','WORKING','\\x00'::bytea) on conflict (id) do nothing`,
    [SESSION, ORG],
  );
  await pool.query(
    `with v as (
       insert into playbook_versions (organization_id, layer, content)
       select null, 'platform', E'## Identidade\\nAssistente de teste.'
       where not exists (select 1 from playbook_pointers where organization_id is null and layer = 'platform')
       returning id)
     insert into playbook_pointers (organization_id, layer, version_id)
     select null, 'platform', id from v`,
  );
});

beforeEach(async () => {
  seqsEnviados = [];
  await pool.query("delete from send_ledger where organization_id = $1", [ORG]);
  await pool.query("delete from messages where organization_id = $1", [ORG]);
  await pool.query("delete from job_queue where organization_id = $1", [ORG]);
  await pool.query("delete from conversations where organization_id = $1", [ORG]);
  await pool.query("delete from contacts where organization_id = $1", [ORG]);
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number)
     values ($1,$2,'Lead de teste','+5511900000831')`,
    [CONTACT, ORG],
  );
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id, status, is_group)
     values ($1,$2,$3,$4,'ai_handling',false)`,
    [CONV, ORG, CONTACT, SESSION],
  );
});

describe("a leitura: o que deste job já saiu, e o lead escreveu depois?", () => {
  it("conta accepted, queued e requested com mensagem que saiu; não conta failed, vetoed, requested sem mensagem nem o 101", async () => {
    const inbound = await mensagem({ direcao: "inbound", em: haSegundos(1200) });
    const job = await jobPendente(inbound, 1);
    await linhaDoLivro(job, 1, "accepted", haSegundos(900));
    await linhaDoLivro(job, 2, "queued", haSegundos(890));
    await linhaDoLivro(job, 3, "failed", haSegundos(880));
    await linhaDoLivro(job, 4, "vetoed", haSegundos(870));
    // O worker morreu depois de o canal aceitar: a mensagem existe com o id da chave.
    const chave5 = crypto.randomUUID();
    await linhaDoLivro(job, 5, "requested", haSegundos(860), { id: chave5 });
    await mensagem({ direcao: "outbound", em: haSegundos(860), id: chave5, status: "sent" });
    // Morreu antes do canal: nada saiu, o seq pode ser reusado.
    await linhaDoLivro(job, 6, "requested", haSegundos(850));
    await linhaDoLivro(job, 101, "accepted", haSegundos(840));
    expect(await m.seq.lerSaidasAnterioresDoJob(pool, ORG, job, CONV)).toEqual({
      maiorSeqQueSaiu: 5,
      leadEscreveuDepois: false,
    });
    await mensagem({ direcao: "inbound", em: haSegundos(600) });
    expect(await m.seq.lerSaidasAnterioresDoJob(pool, ORG, job, CONV)).toEqual({
      maiorSeqQueSaiu: 5,
      leadEscreveuDepois: true,
    });
  });

  it("job sem nada que saiu: zero, mesmo com mensagem do lead", async () => {
    const inbound = await mensagem({ direcao: "inbound", em: haSegundos(60) });
    const job = await jobPendente(inbound, 0);
    await linhaDoLivro(job, 1, "failed", haSegundos(50));
    await mensagem({ direcao: "inbound", em: haSegundos(10) });
    expect(await m.seq.lerSaidasAnterioresDoJob(pool, ORG, job, CONV)).toEqual({
      maiorSeqQueSaiu: 0,
      leadEscreveuDepois: false,
    });
  });

  it("mensagem do lead em OUTRA organização ou só antes da saída não conta", async () => {
    const inbound = await mensagem({ direcao: "inbound", em: haSegundos(1200) });
    const job = await jobPendente(inbound, 1);
    await linhaDoLivro(job, 1, "accepted", haSegundos(900));
    expect((await m.seq.lerSaidasAnterioresDoJob(pool, ORG, job, CONV)).leadEscreveuDepois).toBe(false);
    expect(await m.seq.lerSaidasAnterioresDoJob(pool, "ddd83000-0000-4000-8000-0000000000ff", job, CONV)).toEqual({
      maiorSeqQueSaiu: 0,
      leadEscreveuDepois: false,
    });
  });
});

describe("a porta: o handler real numera a mensagem nova do job que roda de novo", () => {
  async function cenaDoCasoMedido(opts: { leadEscreveuDepois: boolean; tentativasJaGastas: number }) {
    const original = await mensagem({ direcao: "inbound", em: haSegundos(1500), texto: "Tenho vontade de fazer" });
    const job = await jobPendente(original, opts.tentativasJaGastas);
    // A 1ª execução mandou a pergunta e o livro a registrou.
    const saiu = await mensagem({ direcao: "outbound", em: haSegundos(1200) });
    await linhaDoLivro(job, 1, "accepted", haSegundos(1200), { msg: saiu });
    if (opts.leadEscreveuDepois) {
      await mensagem({ direcao: "inbound", em: haSegundos(1150), texto: "se fosse para escolher seria em março" });
    }
    await rodaOJob(job, "Só mais uma pergunta: hoje você já tem advogado cuidando disso?");
  }

  it("o caso medido: reaper refez o job e o lead escreveu depois — a mensagem nova sai com o seq 2", async () => {
    await cenaDoCasoMedido({ leadEscreveuDepois: true, tentativasJaGastas: 1 });
    expect(seqsEnviados).toEqual([2]);
  });

  it("job que voltou à fila sem gastar tentativa (saldo, agenda) e o lead escreveu depois: também sai com o seq 2", async () => {
    await cenaDoCasoMedido({ leadEscreveuDepois: true, tentativasJaGastas: 0 });
    expect(seqsEnviados).toEqual([2]);
  });

  it("controle: sem mensagem nova do lead, segue o seq 1 — a colisão no livro suprime a fala repetida", async () => {
    await cenaDoCasoMedido({ leadEscreveuDepois: false, tentativasJaGastas: 1 });
    expect(seqsEnviados).toEqual([1]);
  });
});
