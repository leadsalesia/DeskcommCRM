import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { decidirRajada } from "@/lib/agent-engine/edge/crm/debounce";
import {
  encerrarAvisoDaInsistencia,
  estaInsistindo,
} from "@/lib/agent-engine/queue/insistencia";
import {
  TITULO_DA_INSISTENCIA,
  claimJobs,
  enqueueJob,
  failJob,
  reapExpiredJobs,
} from "@/lib/agent-engine/queue/queue";

/**
 * O CLIENTE NÃO FICA SEM RESPOSTA PORQUE A IA FALHOU 5 VEZES (`insistencia.ts`).
 *
 * Caso de campo (29/12/2026): o processo da IA caiu cinco vezes por causa de PDFs
 * de outras conversas; a resposta que estava em andamento nas cinco foi descartada
 * e o cliente seguia sem resposta no dia seguinte.
 *
 * O que só um Postgres prova: a decisão inteira (morrer, insistir, quando, avisar)
 * é SQL, no mesmo statement que devolve o job à fila.
 */
if (!process.env.TEST_DB_CONTAINER) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${Number(process.env.TEST_DB_PORT ?? 54329)}/postgres`,
  max: 2,
});

const ORG = "15157e00-1260-4000-8000-000000000001";
const CONTATO = "15157e00-1260-4000-8000-000000000002";
const CONVERSA = "15157e00-1260-4000-8000-000000000003";
const EU = "agent-engine-insiste-1";
const ERRO = new Error("o provedor caiu");

async function respostaNaQuinta(opts: { idade?: string; payload?: Record<string, unknown> } = {}) {
  const { job } = await enqueueJob(pool, ORG, {
    kind: "inbound_turn",
    leadId: CONTATO,
    payload: opts.payload ?? { conversation_id: CONVERSA },
  });
  await pool.query(
    "update job_queue set attempts = 4, created_at = now() - $2::interval where id = $1",
    [job.id, opts.idade ?? "3 minutes"],
  );
  return job.id;
}

async function claimar(id: string) {
  await pool.query("update job_queue set run_after = now() - interval '1 second' where id = $1", [id]);
  const pego = (await claimJobs(pool, { workerId: EU, maxConcurrency: 8 })).find((j) => j.id === id);
  expect(pego, "o claim tinha de pegar o job").toBeDefined();
  return pego!;
}

async function ler(id: string) {
  const { rows } = await pool.query<{ status: string; attempts: number; espera_s: number }>(
    `select status, attempts, round(extract(epoch from run_after - now()))::int as espera_s
       from job_queue where id = $1`,
    [id],
  );
  return rows[0]!;
}

async function avisos() {
  const { rows } = await pool.query(
    `select kind, severity, title, status, ref_kind, ref_id, body
       from agent_inbox_items where organization_id = $1 order by created_at`,
    [ORG],
  );
  return rows;
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name)
     values ($1, 'org-insiste', 'Org Insiste LTDA', 'Org Insiste') on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number)
     values ($1, $2, 'Contato de teste', '+5511900001260') on conflict (id) do nothing`,
    [CONTATO, ORG],
  );
});

afterEach(async () => {
  await pool.query("delete from agent_inbox_items where organization_id = $1", [ORG]);
  await pool.query("delete from job_queue where organization_id = $1", [ORG]);
});

afterAll(async () => {
  await pool.end();
});

describe("a resposta a um cliente segue tentando depois da 5ª falha", () => {
  it("dez falhas depois do limite e ela continua viva, a cada 2 min, com UM aviso na Central", async () => {
    const id = await respostaNaQuinta();
    for (let i = 0; i < 11; i += 1) {
      const pego = await claimar(id);
      expect(estaInsistindo(pego), `volta ${i}`).toBe(i > 0);
      expect((await failJob(pool, id, EU, ERRO))?.status, `volta ${i}`).toBe("pending");
      const { espera_s } = await ler(id);
      expect(espera_s, `volta ${i}`).toBeGreaterThan(110);
      expect(espera_s, `volta ${i}`).toBeLessThanOrEqual(120);
    }
    expect((await ler(id)).attempts).toBe(15);
    const abertos = await avisos();
    expect(abertos).toHaveLength(1);
    expect(abertos[0]).toMatchObject({
      kind: "message_send_stuck",
      severity: "critical",
      title: TITULO_DA_INSISTENCIA,
      status: "open",
      ref_kind: "conversation",
      ref_id: CONVERSA,
    });
    expect(abertos[0].body).toContain("o provedor caiu");
  });

  it.each([
    ["2 hours", 600],
    ["10 hours", 1800],
  ])("com %s de idade, espera %i s entre tentativas", async (idade, segundos) => {
    const id = await respostaNaQuinta({ idade });
    await claimar(id);
    await failJob(pool, id, EU, ERRO);
    const { status, espera_s } = await ler(id);
    expect(status).toBe("pending");
    expect(espera_s).toBeGreaterThan(segundos - 10);
    expect(espera_s).toBeLessThanOrEqual(segundos);
  });

  it("perto das 24 h do WhatsApp, a resposta livre já não chega: aí morre, com aviso", async () => {
    const id = await respostaNaQuinta({ idade: "23 hours 5 minutes" });
    await claimar(id);
    expect((await failJob(pool, id, EU, ERRO))?.status).toBe("dead");
    expect((await avisos()).map((a) => a.kind)).toEqual(["job_dead"]);
  });

  it("vale também quando o que falhou foi o worker: no boot e no timeout da fila", async () => {
    for (const opts of [{ visibilityTimeoutMs: 600_000, workerReiniciado: EU }, { visibilityTimeoutMs: 1 }]) {
      const id = await respostaNaQuinta();
      await claimar(id);
      await pool.query("update job_queue set locked_at = now() - interval '1 second' where id = $1", [id]);
      expect(await reapExpiredJobs(pool, opts)).toEqual({ revived: 1, dead: 0 });
      const { status, espera_s } = await ler(id);
      expect(status).toBe("pending");
      expect(espera_s).toBeGreaterThan(110);
      expect((await avisos()).map((a) => a.title)).toEqual([TITULO_DA_INSISTENCIA]);
      await pool.query("delete from agent_inbox_items where organization_id = $1", [ORG]);
      await pool.query("delete from job_queue where organization_id = $1", [ORG]);
    }
  });

  it("conversa torta no payload não derruba o statement: o job segue, sem aviso", async () => {
    // O reaper roda no boot: um cast que lança aqui impediria o worker de subir.
    const id = await respostaNaQuinta({ payload: { conversation_id: "não-é-uuid" } });
    await claimar(id);
    expect((await failJob(pool, id, EU, ERRO))?.status).toBe("pending");
    expect(await avisos()).toEqual([]);
  });

  it("a resposta saiu: o aviso daquela conversa se fecha, e o de outra fica", async () => {
    const id = await respostaNaQuinta();
    await claimar(id);
    await failJob(pool, id, EU, ERRO);
    await pool.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, ref_kind, ref_id)
       values ($1, 'message_send_stuck', 'critical', $2, 'conversation', gen_random_uuid())`,
      [ORG, TITULO_DA_INSISTENCIA],
    );
    const pego = await claimar(id);
    expect(await encerrarAvisoDaInsistencia(pool, pego)).toBe(1);
    expect((await avisos()).map((a) => [a.ref_id === CONVERSA, a.status]).sort()).toEqual([
      [false, "open"],
      [true, "resolved"],
    ]);
  });
});

describe("a mensagem nova do cliente não espera junto com quem insiste", () => {
  const deslizante = { tetoMs: 30_000, esperaMidiaMs: 20_000, tipo: "text" };

  it("abre o próprio turno; na tentativa rápida, segue de carona como antes", async () => {
    const id = await respostaNaQuinta();
    await claimar(id);
    await failJob(pool, id, EU, ERRO);
    const alvo = { organizationId: ORG, contactId: CONTATO };
    expect((await decidirRajada(pool, alvo, 8_000, Date.now(), deslizante)).tipo).toBe("enfileirar");
    expect((await decidirRajada(pool, alvo, 8_000)).tipo).toBe("enfileirar");

    await pool.query("update job_queue set attempts = 1 where id = $1", [id]);
    expect(await decidirRajada(pool, alvo, 8_000, Date.now(), deslizante)).toEqual({ tipo: "coalescido", jobId: id });
  });
});
