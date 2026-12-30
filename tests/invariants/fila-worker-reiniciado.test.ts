import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { claimJobs, reapExpiredJobs } from "@/lib/agent-engine/queue/queue";

/**
 * O worker que cai e volta retoma na hora o que deixou no meio.
 *
 * Medido em produção (30/12/2026): o processo caía, o contêiner voltava em
 * segundos, e o turno que estava em andamento esperava os 10 minutos do
 * visibility timeout, com o cliente esperando junto. O id do worker é
 * `hostname + pid`, igual depois do reinício, então no boot ele reconhece o
 * próprio trabalho órfão.
 *
 * Roda contra o Postgres do `scripts/test-db.sh`: a regra inteira é SQL.
 */
if (!process.env.TEST_DB_CONTAINER) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${Number(process.env.TEST_DB_PORT ?? 54329)}/postgres`,
  max: 2,
});

const ORG = "0be7a70a-1260-4000-8000-000000000001";
const EU = "agent-engine-conteiner-1";
const OUTRO = "agent-engine-outro-1";
const DEZ_MIN = 600_000;

const contato = (n: number) => `0be7a70a-1260-4000-8000-0000000001${String(n).padStart(2, "0")}`;

async function emAndamento(
  n: number,
  dono: string,
  opts: { attempts?: number; haMin?: number; kind?: string } = {},
) {
  const { rows } = await pool.query<{ id: string }>(
    `insert into job_queue (organization_id, contact_id, kind, payload, status, attempts, locked_by, locked_at)
     values ($1, $2, $6, '{}'::jsonb, 'running', $3, $4, now() - ($5 * interval '1 minute'))
     returning id`,
    [ORG, contato(n), opts.attempts ?? 1, dono, opts.haMin ?? 1, opts.kind ?? "inbound_turn"],
  );
  return rows[0]!.id;
}

async function ler(id: string) {
  const { rows } = await pool.query<{
    status: string;
    locked_by: string | null;
    last_error: string | null;
    espera_s: number;
  }>(
    `select status, locked_by, last_error, round(extract(epoch from run_after - now()))::int as espera_s
       from job_queue where id = $1`,
    [id],
  );
  return rows[0]!;
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name)
     values ($1, 'org-worker-reiniciado', 'Org Worker LTDA', 'Org Worker') on conflict (id) do nothing`,
    [ORG],
  );
  for (const n of [1, 2, 3]) {
    await pool.query(
      `insert into contacts (id, organization_id, name, phone_number)
       values ($1, $2, 'Contato de teste', $3) on conflict (id) do nothing`,
      [contato(n), ORG, `+55119000012${String(n).padStart(2, "0")}`],
    );
  }
});

afterEach(async () => {
  await pool.query("delete from agent_inbox_items where organization_id = $1", [ORG]);
  await pool.query("delete from job_queue where organization_id = $1", [ORG]);
});

afterAll(async () => {
  await pool.end();
});

describe("reapExpiredJobs no boot do worker", () => {
  it("solta o job do processo anterior deste worker sem esperar o timeout", async () => {
    const meu = await emAndamento(1, EU);

    expect(await reapExpiredJobs(pool, { visibilityTimeoutMs: DEZ_MIN, workerReiniciado: EU })).toEqual({
      revived: 1,
      dead: 0,
    });

    const depois = await ler(meu);
    expect(depois).toMatchObject({ status: "pending", locked_by: null });
    expect(depois.last_error).toBe("worker reiniciou no meio do trabalho");
    // Segundos, e não os 10 minutos. O intervalo é o do `failJob`.
    expect(depois.espera_s).toBeGreaterThan(5);
    expect(depois.espera_s).toBeLessThanOrEqual(10);

    await pool.query("update job_queue set run_after = now() where id = $1", [meu]);
    const claimados = await claimJobs(pool, { workerId: EU, maxConcurrency: 8 });
    expect(claimados.map((j) => j.id)).toContain(meu);
  });

  it("não toca no job que OUTRO worker tem em andamento", async () => {
    const alheio = await emAndamento(2, OUTRO);
    await reapExpiredJobs(pool, { visibilityTimeoutMs: DEZ_MIN, workerReiniciado: EU });
    expect(await ler(alheio)).toMatchObject({ status: "running", locked_by: OUTRO });
  });

  it("fora do boot, o job recente do próprio worker continua com ele", async () => {
    const meu = await emAndamento(1, EU);
    expect(await reapExpiredJobs(pool, { visibilityTimeoutMs: DEZ_MIN })).toEqual({ revived: 0, dead: 0 });
    expect(await ler(meu)).toMatchObject({ status: "running", locked_by: EU });
  });

  it("o timeout segue valendo para worker que não voltou", async () => {
    const velho = await emAndamento(3, OUTRO, { haMin: 11 });
    await reapExpiredJobs(pool, { visibilityTimeoutMs: DEZ_MIN, workerReiniciado: EU });
    const depois = await ler(velho);
    expect(depois.status).toBe("pending");
    expect(depois.last_error).toBe("visibility timeout excedido (worker morto?)");
    expect(depois.espera_s).toBeLessThanOrEqual(0);
  });

  it("trabalho de bastidor que derruba o worker toda vez espera mais e acaba morto, com aviso", async () => {
    const quarta = await emAndamento(1, EU, { attempts: 4, kind: "followup_turn" });
    const ultima = await emAndamento(2, EU, { attempts: 5, kind: "followup_turn" });

    expect(await reapExpiredJobs(pool, { visibilityTimeoutMs: DEZ_MIN, workerReiniciado: EU })).toEqual({
      revived: 1,
      dead: 1,
    });

    expect((await ler(quarta)).espera_s).toBeGreaterThan(70);
    expect((await ler(ultima)).status).toBe("dead");
    const { rows } = await pool.query("select body from agent_inbox_items where ref_id = $1", [ultima]);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toContain("worker reiniciou no meio do trabalho");
  });
});
