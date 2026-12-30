import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { decidirRajada } from "@/lib/agent-engine/edge/crm/debounce";
import {
  encerrarAvisosDaInsistencia,
  estaInsistindo,
  motivoParaNaoResponder,
} from "@/lib/agent-engine/queue/insistencia";
import {
  TITULO_DA_INSISTENCIA,
  cancelJob,
  claimJobs,
  completeJob,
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
const SESSAO = "15157e00-1260-4000-8000-000000000004";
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

/** O job já insistindo (6ª tentativa), como o worker o recebe do claim. */
async function insistindo() {
  const id = await respostaNaQuinta();
  await claimar(id);
  await failJob(pool, id, EU, ERRO);
  return claimar(id);
}

async function mensagem(
  direcao: "inbound" | "outbound",
  sentVia: string,
  status: string,
  haSegundos = 0,
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into messages (organization_id, conversation_id, channel_session_id, contact_id,
                           type, direction, status, body, sent_via, created_at)
     values ($1, $2, $3, $4, 'text', $5, $6, 'texto', $7, now() - ($8 * interval '1 second'))
     returning id`,
    [ORG, CONVERSA, SESSAO, CONTATO, direcao, status, sentVia, haSegundos],
  );
  return rows[0]!.id;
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
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
     values ($1, $2, 'insiste', 'WORKING', '\\x00'::bytea) on conflict (id) do nothing`,
    [SESSAO, ORG],
  );
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id)
     values ($1, $2, $3, $4) on conflict (id) do nothing`,
    [CONVERSA, ORG, CONTATO, SESSAO],
  );
});

afterEach(async () => {
  await pool.query("delete from agent_inbox_items where organization_id = $1", [ORG]);
  await pool.query("update conversations set last_handoff_at = null where id = $1", [CONVERSA]);
  await pool.query("delete from llm_calls where organization_id = $1", [ORG]);
  await pool.query("delete from messages where organization_id = $1", [ORG]);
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

  it("perto das 24 h do WhatsApp, a resposta livre já não chega: aí morre, e o aviso leva à conversa", async () => {
    // Duas vezes: só um aviso destes fica aberto por conversa, e o segundo descarte não
    // pode derrubar o statement (o job ficaria preso em 'running').
    for (let i = 0; i < 2; i += 1) {
      const id = await respostaNaQuinta({ idade: "23 hours 5 minutes" });
      await claimar(id);
      expect((await failJob(pool, id, EU, ERRO))?.status).toBe("dead");
    }
    const abertos = await avisos();
    expect(abertos).toHaveLength(1);
    expect(abertos[0]).toMatchObject({ kind: "job_dead", ref_kind: "conversation", ref_id: CONVERSA });
    expect(abertos[0].title).toBe("Um cliente ficou sem resposta: a IA parou de tentar");
    expect(abertos[0].body).toContain("o provedor caiu");
  });

  it("quando o que falhou foi o worker, insiste mais devagar: o job pode ser a causa da queda", async () => {
    for (const opts of [{ visibilityTimeoutMs: 600_000, workerReiniciado: EU }, { visibilityTimeoutMs: 1 }]) {
      const id = await respostaNaQuinta();
      await claimar(id);
      await pool.query("update job_queue set locked_at = now() - interval '1 second' where id = $1", [id]);
      expect(await reapExpiredJobs(pool, opts)).toEqual({ revived: 1, dead: 0 });
      const { status, espera_s } = await ler(id);
      expect(status).toBe("pending");
      expect(espera_s).toBeGreaterThan(590);
      expect(espera_s).toBeLessThanOrEqual(600);
      expect((await avisos()).map((a) => a.title)).toEqual([TITULO_DA_INSISTENCIA]);
      await pool.query("delete from agent_inbox_items where organization_id = $1", [ORG]);
      await pool.query("delete from job_queue where organization_id = $1", [ORG]);
    }
  });

  it("modelo já pago 7 vezes sem a resposta sair: passa a tentar de hora em hora", async () => {
    const id = await respostaNaQuinta();
    const pagar = (n: number, tokens: number) =>
      pool.query(
        `insert into llm_calls (organization_id, job_id, purpose, provider, model, output_tokens)
         select $1, $2, 'agent_turn', 'teste', 'teste', $4 from generate_series(1, $3)`,
        [ORG, id, n, tokens],
      );
    await pagar(6, 50);
    await pagar(40, 0); // recusa do provedor não custa nada e não conta
    await claimar(id);
    await failJob(pool, id, EU, ERRO);
    expect((await ler(id)).espera_s).toBeLessThanOrEqual(120);

    await pagar(1, 50);
    await claimar(id);
    await failJob(pool, id, EU, ERRO);
    expect((await ler(id)).espera_s).toBeGreaterThan(3_590);
  });

  it("conversa torta no payload não derruba o statement: o job segue, sem aviso", async () => {
    // O reaper roda no boot: um cast que lança aqui impediria o worker de subir.
    const id = await respostaNaQuinta({ payload: { conversation_id: "não-é-uuid" } });
    await claimar(id);
    expect((await failJob(pool, id, EU, ERRO))?.status).toBe("pending");
    expect(await avisos()).toEqual([]);
  });
});

describe("o aviso se fecha quando ninguém mais insiste, seja por que caminho for", () => {
  it("fica aberto enquanto insiste; fecha quando a resposta sai", async () => {
    const pego = await insistindo();
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(0);
    await completeJob(pool, pego.id, EU);
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(1);
    expect((await avisos())[0].status).toBe("resolved");
  });

  it("fecha quando o banco interrompeu o job (pessoa assumiu) e quando ele foi cancelado", async () => {
    const interrompido = await insistindo();
    await pool.query("update job_queue set status = 'failed', locked_by = null where id = $1", [interrompido.id]);
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(1);

    const cancelado = await insistindo();
    await cancelJob(pool, cancelado.id, EU, "opt-out");
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(1);
  });

  it("no fim das 23 h sobra um aviso só: o de que parou de tentar", async () => {
    const pego = await insistindo();
    await pool.query("update job_queue set created_at = now() - interval '24 hours' where id = $1", [pego.id]);
    expect((await failJob(pool, pego.id, EU, ERRO))?.status).toBe("dead");
    await encerrarAvisosDaInsistencia(pool);
    expect((await avisos()).filter((a) => a.status === "open").map((a) => a.kind)).toEqual(["job_dead"]);
  });

  it("não fecha outro aviso do mesmo tipo", async () => {
    await pool.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, ref_kind, ref_id)
       values ($1, 'message_send_stuck', 'critical', 'Outro aviso', 'conversation', $2)`,
      [ORG, CONVERSA],
    );
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(0);
  });
});

describe("só não responde quando alguém respondeu de verdade", () => {
  it.each([
    ["envio recusado pelo canal", "ai", "failed"],
    ["1ª bolha deste turno, ou a fala de quem passou a conversa", "ai", "sent"],
    ["automação no meio da espera", "automation", "sent"],
    ["integração externa", "system", "delivered"],
    ["pessoa cujo envio falhou", "user", "failed"],
  ])("%s não conta como cliente respondido", async (_nome, sentVia, status) => {
    await mensagem("inbound", "crm", "delivered", 60);
    const pego = await insistindo();
    await mensagem("outbound", sentVia, status);
    // A régua da espera de saldo diria "respondida" aqui: é a coluna que o envio carimba.
    await pool.query("update conversations set last_inbound_at = now() - interval '1 minute', last_outbound_at = now() where id = $1", [CONVERSA]);
    expect(await motivoParaNaoResponder(pool, pego)).toBeNull();
  });

  it.each(["user", "crm"])("pessoa respondeu pelo CRM (%s): encerra sem falar", async (sentVia) => {
    await mensagem("inbound", "crm", "delivered", 60);
    const pego = await insistindo();
    await mensagem("outbound", sentVia, "sent");
    expect(await motivoParaNaoResponder(pool, pego)).toBe("uma_pessoa_respondeu");
  });

  it("do celular, só conta quando a equipe assumiu: a saudação automática tem a mesma origem", async () => {
    await mensagem("inbound", "crm", "delivered", 60);
    const pego = await insistindo();
    await mensagem("outbound", "external_device", "read");
    expect(await motivoParaNaoResponder(pool, pego)).toBeNull();

    await pool.query("update conversations set last_handoff_at = now() where id = $1", [CONVERSA]);
    expect(await motivoParaNaoResponder(pool, pego)).toBe("uma_pessoa_respondeu");
  });

  it("a pessoa respondeu, mas o cliente escreveu de novo: ainda há o que responder", async () => {
    const pego = await insistindo();
    await mensagem("outbound", "user", "sent", 30);
    await mensagem("inbound", "crm", "delivered", 5);
    expect(await motivoParaNaoResponder(pool, pego)).toBeNull();
  });

  it("nas tentativas rápidas esta régua não entra: o turno roda como sempre", async () => {
    const id = await respostaNaQuinta();
    const quinta = await claimar(id);
    await mensagem("outbound", "user", "sent");
    expect(await motivoParaNaoResponder(pool, quinta)).toBeNull();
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

  it("o turno da mensagem nova assume: o antigo sai de cena, e nunca há dois insistindo", async () => {
    const antigo = await insistindo();
    const nova = await enqueueJob(pool, ORG, {
      kind: "inbound_turn",
      leadId: CONTATO,
      payload: { conversation_id: CONVERSA },
    });
    expect(await motivoParaNaoResponder(pool, antigo)).toBe("ha_resposta_para_mensagem_mais_nova");
    // O antigo sai, e o cliente continua esperando: o aviso não pode sumir com ele.
    await completeJob(pool, antigo.id, EU);
    expect(await encerrarAvisosDaInsistencia(pool)).toBe(0);

    // Parado por número fora do ar, o novo pode nunca rodar: o antigo não cede o lugar.
    await pool.query("update job_queue set payload = payload || '{\"held_run_after\":\"x\"}' where id = $1", [nova.job.id]);
    expect(await motivoParaNaoResponder(pool, antigo)).toBeNull();
  });
});
