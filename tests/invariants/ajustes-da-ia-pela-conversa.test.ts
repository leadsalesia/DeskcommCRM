import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * AJUSTES DA IA PELA CONVERSA NO POSTGRES DE VERDADE (PC-069, migration 9048).
 *
 *   1. A tabela é só do servidor: anon e o admin da própria organização (JWT)
 *      recebem `permission denied` em SELECT, INSERT, UPDATE e DELETE — com as
 *      linhas da própria organização existindo (controle positivo).
 *   2. Nem o service_role apaga: ajuste se desliga, não se apaga.
 *   3. A forma: `faca` obrigatório e com teto, `nao_faca` opcional e com teto,
 *      `estado` no vocabulário.
 *   4. A consulta do turno (`lib/agent-engine/agent/ajustes-pela-conversa.ts`)
 *      devolve os ativos do agente e os que valem para todos, nunca os de outro
 *      agente nem os de outra organização, e traz a chave da empresa junto.
 *   5. Apagar a mensagem ou a conversa de origem não apaga o ajuste.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90480000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const VIZINHA = `${P}-0000000000a2`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
let agente = "";
let outroAgente = "";
let agenteDaVizinha = "";

async function como(papel: "anon" | "authenticated" | "service_role", sql: string): Promise<unknown> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${papel}`);
    if (papel === "authenticated") {
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: ADMIN_DA_ORG, role: "authenticated" })]);
    }
    return (await c.query(sql)).rows;
  } finally {
    await c.query("rollback");
    c.release();
  }
}

async function criarAgente(org: string, nome: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into ai_agents (organization_id, name, system_prompt, model) values ($1, $2, 'p', 'anthropic/claude-sonnet-4-6') returning id`,
    [org, nome],
  );
  return rows[0]!.id;
}

/** A MESMA consulta do turno. Se ela mudar lá, muda aqui — o par é o teste. */
async function doTurno(org: string, agentId: string | null) {
  const { rows } = await pool.query<{ chave: unknown; id: string | null; faca: string | null }>(
    `select o.settings->'ajuste_pela_conversa' as chave, a.id, a.nao_faca, a.faca
       from organizations o
       left join ai_ajustes_pela_conversa a
         on a.organization_id = o.id
        and a.estado = 'ativo'
        and (a.agent_id is null or a.agent_id = $2)
      where o.id = $1
      order by a.created_at asc nulls last, a.id asc
      limit $3`,
    [org, agentId, 12],
  );
  return rows;
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'inv-ajuste-a', 'Ajuste A LTDA', 'Ajuste A', '{"ajuste_pela_conversa":{"ligado":true}}'::jsonb),
            ($2, 'inv-ajuste-b', 'Ajuste B LTDA', 'Ajuste B', '{}'::jsonb)
     on conflict (id) do nothing`,
    [ORG, VIZINHA],
  );
  agente = await criarAgente(ORG, "Agente do ajuste");
  outroAgente = await criarAgente(ORG, "Outro agente");
  agenteDaVizinha = await criarAgente(VIZINHA, "Agente da vizinha");
  await pool.query(
    // `created_at` explícito: num INSERT só, `now()` é o mesmo para todas as linhas
    // e o desempate cairia no id (aleatório). Na vida real cada ajuste é um
    // pedido, e a ordem de criação é a que o turno usa.
    `insert into ai_ajustes_pela_conversa (organization_id, agent_id, nao_faca, faca, estado, created_at) values
       ($1, $2, 'Repetir o nome em toda resposta', 'Use o nome uma vez, no começo.', 'ativo', now() - interval '6 minutes'),
       ($1, null, null, 'Responda em até duas frases.', 'ativo', now() - interval '5 minutes'),
       ($1, $3, null, 'Só do outro agente.', 'ativo', now() - interval '4 minutes'),
       ($1, $2, null, 'Desligado não entra.', 'desligado', now() - interval '3 minutes'),
       ($1, $2, null, 'Incorporado não entra.', 'incorporado', now() - interval '2 minutes'),
       ($4, $5, null, 'Da organização vizinha.', 'ativo', now() - interval '1 minute')`,
    [ORG, agente, outroAgente, VIZINHA, agenteDaVizinha],
  );
});

afterAll(async () => {
  await pool.end();
});

describe("ajustes da IA pela conversa (9048)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from ai_ajustes_pela_conversa where organization_id = $1`,
      [ORG],
    );
    expect(rows[0]!.n, "controle positivo: as linhas da própria organização existem").toBe(5);
    for (const papel of ["anon", "authenticated"] as const) {
      await expect(como(papel, `select * from ai_ajustes_pela_conversa`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `delete from ai_ajustes_pela_conversa`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `update ai_ajustes_pela_conversa set estado = 'desligado'`)).rejects.toThrow(/permission denied/);
      await expect(
        como(papel, `insert into ai_ajustes_pela_conversa (organization_id, faca) values ('${ORG}', 'x')`),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("o service_role lê, grava e desliga — e não apaga", async () => {
    await expect(como("service_role", `select id from ai_ajustes_pela_conversa where organization_id = '${ORG}'`)).resolves.toHaveLength(5);
    await expect(
      como("service_role", `update ai_ajustes_pela_conversa set estado = 'desligado' where organization_id = '${ORG}' returning id`),
    ).resolves.toHaveLength(5);
    await expect(como("service_role", `delete from ai_ajustes_pela_conversa where organization_id = '${ORG}'`)).rejects.toThrow(/permission denied/);
  });

  it("a forma: faça obrigatório e com teto, não faça com teto, estado no vocabulário", async () => {
    const inserir = (colunas: string, valores: string) =>
      pool.query(`insert into ai_ajustes_pela_conversa (organization_id, ${colunas}) values ('${ORG}', ${valores})`);
    await expect(inserir("faca", `'   '`)).rejects.toThrow(/ai_ajustes_pela_conversa_faca_check/);
    await expect(inserir("faca", `repeat('a', 301)`)).rejects.toThrow(/ai_ajustes_pela_conversa_faca_check/);
    await expect(inserir("nao_faca, faca", `repeat('a', 201), 'x'`)).rejects.toThrow(/ai_ajustes_pela_conversa_nao_faca_check/);
    await expect(inserir("faca, estado", `'x', 'apagado'`)).rejects.toThrow(/ai_ajustes_pela_conversa_estado_check/);
    await expect(inserir("faca, incorporado_na_versao", `'x', 0`)).rejects.toThrow(/ai_ajustes_pela_conversa_incorporado_na_versao_check/);
  });

  it("⭐ a consulta do turno: os ativos do agente e os de todos, nunca os de outro agente nem os da vizinha", async () => {
    const linhas = await doTurno(ORG, agente);
    expect(linhas.map((l) => l.faca)).toEqual(["Use o nome uma vez, no começo.", "Responda em até duas frases."]);
    expect(linhas[0]!.chave).toEqual({ ligado: true });

    // Turno sem agente publicado: só o que vale para todos.
    expect((await doTurno(ORG, null)).map((l) => l.faca)).toEqual(["Responda em até duas frases."]);
    // O outro agente lê o dele e o de todos — nunca o do primeiro.
    expect((await doTurno(ORG, outroAgente)).map((l) => l.faca)).toEqual(["Responda em até duas frases.", "Só do outro agente."]);

    // A vizinha tem ajuste ativo e a chave DESLIGADA: a linha vem (é o turno que
    // decide pela chave), mas a chave vem nula — e nada da organização A aparece.
    const daVizinha = await doTurno(VIZINHA, agenteDaVizinha);
    expect(daVizinha.map((l) => l.faca)).toEqual(["Da organização vizinha."]);
    expect(daVizinha[0]!.chave).toBeNull();
    // Agente da vizinha perguntando pela organização A não enxerga o ajuste por agente dela.
    expect((await doTurno(ORG, agenteDaVizinha)).map((l) => l.faca)).toEqual(["Responda em até duas frases."]);
  });

  it("organização sem ajuste nenhum devolve uma linha só, com a chave (o turno sabe que está ligada e vazia)", async () => {
    const semAjuste = `${P}-0000000000a3`;
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name, settings)
       values ($1, 'inv-ajuste-c', 'Ajuste C LTDA', 'Ajuste C', '{"ajuste_pela_conversa":{"ligado":true}}'::jsonb)
       on conflict (id) do nothing`,
      [semAjuste],
    );
    const linhas = await doTurno(semAjuste, null);
    expect(linhas).toHaveLength(1);
    expect(linhas[0]!.id).toBeNull();
    expect(linhas[0]!.chave).toEqual({ ligado: true });
  });

  it("apagar o agente leva os ajustes dele; os que valem para todos ficam", async () => {
    await pool.query(`delete from ai_agents where id = $1`, [outroAgente]);
    const { rows } = await pool.query<{ faca: string }>(
      `select faca from ai_ajustes_pela_conversa where organization_id = $1 and estado = 'ativo' order by created_at, id`,
      [ORG],
    );
    expect(rows.map((r) => r.faca)).toEqual(["Use o nome uma vez, no começo.", "Responda em até duas frases."]);
  });
});
