import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * PADRÕES DE RESPOSTA NO POSTGRES DE VERDADE (PC-073, migration 9049).
 *
 *   1. A tabela é só do servidor: anon e o admin da própria organização (JWT)
 *      recebem `permission denied` em SELECT, INSERT, UPDATE e DELETE — com as
 *      linhas da própria organização existindo (controle positivo).
 *   2. Nem o service_role apaga: padrão se suspende, não se apaga.
 *   3. A forma: código no formato, exemplos de 1 a 3, ferramentas da lista
 *      fechada, estado no vocabulário, código único por organização.
 *   4. A consulta do turno (`lib/agent-engine/agent/padroes-do-turno.ts`)
 *      devolve só os LIBERADOS do agente e os que valem para todos, nunca os de
 *      outro agente nem os de outra organização, e diz se há modelo menor
 *      escolhido no painel daquela organização.
 *   5. `llm_calls.situacao_do_padrao` existe e aceita a marca.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90490000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const VIZINHA = `${P}-0000000000a2`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
let agente = "";
let outroAgente = "";
let agenteDaVizinha = "";

const EXEMPLO = `'[{"cliente":"oi","resposta":"Oi! Como posso ajudar?"}]'::jsonb`;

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
  const { rows } = await pool.query<{ modelo_menor: boolean; codigo: string | null }>(
    `select exists (
              select 1 from ai_purpose_bindings b
               where b.organization_id = o.id and b.purpose = $3 and b.is_enabled
            ) as modelo_menor,
            p.id, p.codigo, p.nome, p.quando_vale, p.quando_nao_vale, p.exemplos, p.ferramentas, p.versao
       from organizations o
       left join ai_padroes_de_resposta p
         on p.organization_id = o.id
        and p.estado = 'liberado'
        and (p.agent_id is null or p.agent_id = $2)
      where o.id = $1
      order by p.codigo asc nulls last
      limit $4`,
    [org, agentId, "agent_turn_padrao", 15],
  );
  return rows;
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'inv-padrao-a', 'Padrao A LTDA', 'Padrao A', '{"padroes_no_modelo_menor":{"ligado":true}}'::jsonb),
            ($2, 'inv-padrao-b', 'Padrao B LTDA', 'Padrao B', '{}'::jsonb)
     on conflict (id) do nothing`,
    [ORG, VIZINHA],
  );
  agente = await criarAgente(ORG, "Agente do padrão");
  outroAgente = await criarAgente(ORG, "Outro agente");
  agenteDaVizinha = await criarAgente(VIZINHA, "Agente da vizinha");
  await pool.query(
    `insert into ai_padroes_de_resposta (organization_id, agent_id, codigo, nome, quando_vale, quando_nao_vale, exemplos, estado) values
       ($1, $2,   'P1', 'Abertura', 'só oi', 'pergunta junto', ${EXEMPLO}, 'liberado'),
       ($1, null, 'P2', 'Despedida', 'tchau', 'dúvida junto', ${EXEMPLO}, 'liberado'),
       ($1, $3,   'P3', 'Do outro', 'x', 'y', ${EXEMPLO}, 'liberado'),
       ($1, $2,   'P4', 'Rascunho', 'x', 'y', ${EXEMPLO}, 'rascunho'),
       ($1, $2,   'P5', 'Observação', 'x', 'y', ${EXEMPLO}, 'observacao'),
       ($1, $2,   'P6', 'Suspenso', 'x', 'y', ${EXEMPLO}, 'suspenso'),
       ($4, $5,   'P1', 'Da vizinha', 'x', 'y', ${EXEMPLO}, 'liberado')`,
    [ORG, agente, outroAgente, VIZINHA, agenteDaVizinha],
  );
  await pool.query(
    `insert into ai_purpose_bindings (organization_id, purpose, provider, model_id, is_enabled)
     values ($1, 'agent_turn_padrao', 'anthropic', 'claude-haiku-5-5', true)`,
    [ORG],
  );
});

afterAll(async () => {
  await pool.end();
});

describe("padrões de resposta (9049)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from ai_padroes_de_resposta where organization_id = $1`,
      [ORG],
    );
    expect(rows[0]!.n, "controle positivo: as linhas da própria organização existem").toBe(6);
    for (const papel of ["anon", "authenticated"] as const) {
      await expect(como(papel, `select * from ai_padroes_de_resposta`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `delete from ai_padroes_de_resposta`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `update ai_padroes_de_resposta set estado = 'liberado'`)).rejects.toThrow(/permission denied/);
      await expect(
        como(
          papel,
          `insert into ai_padroes_de_resposta (organization_id, codigo, nome, quando_vale, quando_nao_vale, exemplos)
           values ('${ORG}', 'X1', 'n', 'a', 'b', ${EXEMPLO})`,
        ),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("o service_role lê, grava e suspende — e não apaga", async () => {
    await expect(como("service_role", `select id from ai_padroes_de_resposta where organization_id = '${ORG}'`)).resolves.toHaveLength(6);
    await expect(
      como("service_role", `update ai_padroes_de_resposta set estado = 'suspenso' where organization_id = '${ORG}' returning id`),
    ).resolves.toHaveLength(6);
    await expect(como("service_role", `delete from ai_padroes_de_resposta where organization_id = '${ORG}'`)).rejects.toThrow(/permission denied/);
  });

  it("a forma: código, exemplos de 1 a 3, ferramentas da lista, estado e código único", async () => {
    const inserir = (codigo: string, exemplos: string, extra = "", valorExtra = "") =>
      pool.query(
        `insert into ai_padroes_de_resposta (organization_id, codigo, nome, quando_vale, quando_nao_vale, exemplos${extra})
         values ('${ORG}', '${codigo}', 'n', 'a', 'b', ${exemplos}${valorExtra})`,
      );
    await expect(inserir("p minúsculo", EXEMPLO)).rejects.toThrow(/ai_padroes_de_resposta_codigo_check/);
    await expect(inserir("X2", `'[]'::jsonb`)).rejects.toThrow(/ai_padroes_de_resposta_exemplos_check/);
    await expect(inserir("X3", `'[1,2,3,4]'::jsonb`)).rejects.toThrow(/ai_padroes_de_resposta_exemplos_check/);
    await expect(inserir("X4", `'{"a":1}'::jsonb`)).rejects.toThrow(/ai_padroes_de_resposta_exemplos_check/);
    await expect(inserir("X5", EXEMPLO, ", ferramentas", `, array['request_human_handoff']`)).rejects.toThrow(
      /ai_padroes_de_resposta_ferramentas_check/,
    );
    await expect(inserir("X6", EXEMPLO, ", estado", `, 'apagado'`)).rejects.toThrow(/ai_padroes_de_resposta_estado_check/);
    await expect(inserir("P1", EXEMPLO)).rejects.toThrow(/ai_padroes_de_resposta_codigo_unico/);
    await expect(inserir("X7", EXEMPLO, ", ferramentas", `, array['save_lead_note']`)).resolves.toBeDefined();
  });

  it("⭐ a consulta do turno: só os liberados do agente e os de todos, nunca de outro agente nem da vizinha", async () => {
    await pool.query(`update ai_padroes_de_resposta set estado = 'liberado' where organization_id = $1 and codigo in ('P1','P2','P3')`, [ORG]);
    await pool.query(`update ai_padroes_de_resposta set estado = 'rascunho' where organization_id = $1 and codigo = 'P4'`, [ORG]);
    await pool.query(`update ai_padroes_de_resposta set estado = 'observacao' where organization_id = $1 and codigo = 'P5'`, [ORG]);

    const linhas = await doTurno(ORG, agente);
    expect(linhas.map((l) => l.codigo)).toEqual(["P1", "P2"]);
    expect(linhas[0]!.modelo_menor).toBe(true);

    // Turno sem agente publicado: só o que vale para todos.
    expect((await doTurno(ORG, null)).map((l) => l.codigo)).toEqual(["P2"]);
    // O outro agente lê o dele e o de todos.
    expect((await doTurno(ORG, outroAgente)).map((l) => l.codigo)).toEqual(["P2", "P3"]);

    // A vizinha: o padrão dela, e SEM modelo menor no painel (o binding é da A).
    const daVizinha = await doTurno(VIZINHA, agenteDaVizinha);
    expect(daVizinha.map((l) => l.codigo)).toEqual(["P1"]);
    expect(daVizinha[0]!.modelo_menor).toBe(false);
    // Agente da vizinha perguntando pela organização A não enxerga o padrão por agente dela.
    expect((await doTurno(ORG, agenteDaVizinha)).map((l) => l.codigo)).toEqual(["P2"]);
  });

  it("organização sem padrão devolve uma linha só, sem código (o turno sabe que está vazia)", async () => {
    const semPadrao = `${P}-0000000000a3`;
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name, settings)
       values ($1, 'inv-padrao-c', 'Padrao C LTDA', 'Padrao C', '{}'::jsonb)
       on conflict (id) do nothing`,
      [semPadrao],
    );
    const linhas = await doTurno(semPadrao, null);
    expect(linhas).toHaveLength(1);
    expect(linhas[0]!.codigo).toBeNull();
    expect(linhas[0]!.modelo_menor).toBe(false);
  });

  it("llm_calls.situacao_do_padrao existe e aceita a marca", async () => {
    const { rows } = await pool.query<{ situacao_do_padrao: string }>(
      `insert into llm_calls (organization_id, purpose, provider, model, input_tokens, output_tokens, cost_cents, latency_ms, status)
       values ($1, 'agent_turn_padrao', 'anthropic', 'claude-haiku-5-5', 1, 1, 0, 1, 'ok')
       returning id`,
      [ORG],
    );
    const id = (rows[0] as unknown as { id: string }).id;
    await pool.query(`update llm_calls set situacao_do_padrao = 'padrao:P1' where id = $1`, [id]);
    const lido = await pool.query<{ situacao_do_padrao: string }>(`select situacao_do_padrao from llm_calls where id = $1`, [id]);
    expect(lido.rows[0]!.situacao_do_padrao).toBe("padrao:P1");
  });
});
