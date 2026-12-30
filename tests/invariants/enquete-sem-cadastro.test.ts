import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * ENQUETE SEM CADASTRO NO POSTGRES DE VERDADE (PC-124, migration 9071).
 *
 *   1. `enquetes_vistas` é só do servidor: anon e o admin da própria organização
 *      (JWT) recebem `permission denied` em SELECT, INSERT, UPDATE e DELETE, com
 *      a linha da própria organização existindo (controle); nem o service_role apaga.
 *   2. A forma: uma linha por mensagem, grupo e id no formato certo, até 12 opções.
 *   3. As colunas novas nascem desligadas, e o prazo de chamar de novo é 1 a 90.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90710000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
const GRUPO = "120363000000009071@g.us";

async function como(papel: "anon" | "authenticated" | "service_role", sql: string): Promise<unknown[]> {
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

const inserir = (extra: { grupo?: string; mensagem?: string; opcoes?: string; autor?: string } = {}) =>
  pool.query(
    `insert into enquetes_vistas (organization_id, group_chat_id, mensagem_id, opcoes, autor) values ($1, $2, $3, $4::jsonb, $5)`,
    [ORG, extra.grupo ?? GRUPO, extra.mensagem ?? "ABCDEF123456", extra.opcoes ?? '[{"valor":"Sim","chamar":true}]', extra.autor ?? "proprio"],
  );

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'inv-enquete-vista-a', 'Enquete Vista A LTDA', 'Enquete Vista A', '{}'::jsonb) on conflict (id) do nothing`,
    [ORG],
  );
  await inserir();
});

afterAll(async () => {
  await pool.end();
});

describe("enquete sem cadastro (9071)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem; ninguém apaga pela REST", async () => {
    expect(await como("service_role", `select id from enquetes_vistas where organization_id = '${ORG}'`)).toHaveLength(1);
    for (const papel of ["anon", "authenticated"] as const) {
      for (const sql of [
        `select * from enquetes_vistas`,
        `update enquetes_vistas set pergunta = 'x'`,
        `delete from enquetes_vistas`,
        `insert into enquetes_vistas (organization_id, group_chat_id, mensagem_id) values ('${ORG}', '${GRUPO}', 'ZZZZZZ123456')`,
      ]) {
        await expect(como(papel, sql)).rejects.toThrow(/permission denied/);
      }
    }
    await expect(como("service_role", `delete from enquetes_vistas`)).rejects.toThrow(/permission denied/);
  });

  it("a forma: uma por mensagem, grupo e id válidos, até 12 opções, papel conhecido", async () => {
    await expect(inserir()).rejects.toThrow(/enquetes_vistas_uma_por_mensagem/);
    await expect(inserir({ mensagem: "OUTRA1234567", grupo: "5531999999999@c.us" })).rejects.toThrow(/enquetes_vistas_group_chat_id_check/);
    await expect(inserir({ mensagem: "com espaço" })).rejects.toThrow(/enquetes_vistas_mensagem_id_check/);
    const treze = JSON.stringify(Array.from({ length: 13 }, (_, i) => ({ valor: String(i), chamar: true })));
    await expect(inserir({ mensagem: "TREZE1234567", opcoes: treze })).rejects.toThrow(/enquetes_vistas_opcoes_check/);
    await expect(inserir({ mensagem: "PAPEL1234567", autor: "dono" })).rejects.toThrow(/enquetes_vistas_autor_check/);
  });

  it("as colunas novas nascem desligadas, e chamar de novo vai de 1 a 90 dias", async () => {
    const { rows } = await pool.query(
      `insert into abordagem_grupo_config (organization_id) values ($1)
       on conflict (organization_id) do update set organization_id = excluded.organization_id
       returning chama_sem_cadastro, rechama_apos_dias, recuperar_votos_desde, dialogos_rechamada, mensagens_rechamada, recuperar_votos_tentativas, votos_valem_desde, intervalo_rechamada_h`,
      [ORG],
    );
    expect(rows[0]).toEqual({
      chama_sem_cadastro: false,
      rechama_apos_dias: null,
      recuperar_votos_desde: null,
      dialogos_rechamada: [],
      mensagens_rechamada: [],
      recuperar_votos_tentativas: 0,
      votos_valem_desde: null,
      intervalo_rechamada_h: null,
    });
    await expect(pool.query(`update abordagem_grupo_config set dialogos_rechamada = array['x'] where organization_id = $1`, [ORG])).rejects.toThrow(
      /abordagem_grupo_config_dialogos_rechamada_check/,
    );
    for (const n of [11, 169]) {
      await expect(pool.query(`update abordagem_grupo_config set intervalo_rechamada_h = $2 where organization_id = $1`, [ORG, n])).rejects.toThrow(
        /abordagem_grupo_config_intervalo_rechamada_h_check/,
      );
    }
    for (const n of [0, 91]) {
      await expect(pool.query(`update abordagem_grupo_config set rechama_apos_dias = $2 where organization_id = $1`, [ORG, n])).rejects.toThrow(
        /abordagem_grupo_config_rechama_apos_dias_check/,
      );
    }
  });
});
