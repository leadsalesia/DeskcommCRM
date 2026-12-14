import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * ABORDAGEM DE QUEM ENTRA NO GRUPO NO POSTGRES DE VERDADE (PC-076, migration 9049).
 *
 *   1. As duas tabelas são só do servidor: anon e o admin da própria
 *      organização (JWT) recebem `permission denied` em SELECT, INSERT, UPDATE e
 *      DELETE — com as linhas da própria organização existindo (controle).
 *   2. A forma: uma linha por pessoa e organização (hash único); telefone só
 *      enquanto a sequência anda; estado e motivo em vocabulário fechado;
 *      diálogos e grupos só no formato da plataforma; janela coerente.
 *   3. Nem o service_role apaga linha: ela é o que impede a segunda abordagem.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90490000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
const HASH = "a".repeat(64);
const HASH_2 = "b".repeat(64);
const GRUPO = "120363000000000001@g.us";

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

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'inv-abordagem-a', 'Abordagem A LTDA', 'Abordagem A', '{}'::jsonb) on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into abordagem_grupo_config (organization_id, ligada, dialogos, grupos)
     values ($1, false, array['0123456789abcdef01234567'], array[$2]) on conflict (organization_id) do nothing`,
    [ORG, GRUPO],
  );
  await pool.query(
    `insert into abordagens_de_grupo (organization_id, telefone_hash, telefone, group_chat_id)
     values ($1, $2, '5531999990000', $3) on conflict do nothing`,
    [ORG, HASH, GRUPO],
  );
});

afterAll(async () => {
  await pool.end();
});

describe("abordagem de quem entra no grupo (9049)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    // Controle positivo: as linhas existem.
    const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from abordagens_de_grupo where organization_id = $1`, [ORG]);
    expect(rows[0]!.n).toBeGreaterThan(0);
    for (const papel of ["anon", "authenticated"] as const) {
      for (const tabela of ["abordagem_grupo_config", "abordagens_de_grupo"]) {
        await expect(como(papel, `select * from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `delete from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `update ${tabela} set updated_at = now()`)).rejects.toThrow(/permission denied/);
      }
      await expect(
        como(papel, `insert into abordagens_de_grupo (organization_id, telefone_hash, group_chat_id) values ('${ORG}', '${HASH_2}', '${GRUPO}')`),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("nem o service_role apaga: a linha é o que impede a segunda abordagem", async () => {
    await expect(como("service_role", `delete from abordagens_de_grupo`)).rejects.toThrow(/permission denied/);
    await expect(como("service_role", `delete from abordagem_grupo_config`)).rejects.toThrow(/permission denied/);
  });

  it("a forma: uma por pessoa, telefone só enquanto anda, vocabulário fechado, formatos da plataforma", async () => {
    await expect(
      pool.query(`insert into abordagens_de_grupo (organization_id, telefone_hash, group_chat_id) values ($1, $2, $3)`, [ORG, HASH, GRUPO]),
    ).rejects.toThrow(/abordagens_de_grupo_uma_por_pessoa/);
    await expect(
      pool.query(`update abordagens_de_grupo set estado = 'concluida' where organization_id = $1 and telefone_hash = $2`, [ORG, HASH]),
    ).rejects.toThrow(/abordagens_de_grupo_telefone_so_enquanto_anda/);
    await expect(
      pool.query(`update abordagens_de_grupo set estado = 'qualquer' where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/abordagens_de_grupo_estado_check/);
    await expect(
      pool.query(`update abordagens_de_grupo set telefone = '+55 31 9999' where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/abordagens_de_grupo_telefone_check/);
    await expect(
      pool.query(`update abordagem_grupo_config set dialogos = array['nao-e-id'] where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/abordagem_grupo_config_dialogos_check/);
    await expect(
      pool.query(`update abordagem_grupo_config set grupos = array['5531999990000@c.us'] where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/abordagem_grupo_config_grupos_check/);
    await expect(
      pool.query(`update abordagem_grupo_config set janela_inicio = 20, janela_fim = 9 where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/abordagem_grupo_config_janela/);
    // No máximo um envio em andamento por organização (o índice parcial).
    await pool.query(
      `insert into abordagens_de_grupo (organization_id, telefone_hash, telefone, group_chat_id, estado)
       values ($1, $2, '5531911112222', $3, 'enviando')`,
      [ORG, "c".repeat(64), GRUPO],
    );
    await expect(
      pool.query(
        `insert into abordagens_de_grupo (organization_id, telefone_hash, telefone, group_chat_id, estado)
         values ($1, $2, '5531933334444', $3, 'enviando')`,
        [ORG, "d".repeat(64), GRUPO],
      ),
    ).rejects.toThrow(/abordagens_de_grupo_um_envio_por_organizacao/);
    // Terminar a sequência apagando o número é aceito.
    await pool.query(
      `update abordagens_de_grupo set estado = 'concluida', telefone = null where organization_id = $1 and telefone_hash = $2`,
      [ORG, HASH],
    );
  });

  it("⭐ todo update renova `updated_at` (a arrumação de linha presa depende disso)", async () => {
    // Mesmo pedindo uma data velha, o gatilho grava a hora do update: uma linha
    // que acabou de ser reivindicada nunca parece "presa".
    const { rows } = await pool.query<{ atrasada: boolean }>(
      `update abordagens_de_grupo set updated_at = now() - interval '1 hour'
        where organization_id = $1 and telefone_hash = $2
       returning updated_at < now() - interval '1 minute' as atrasada`,
      [ORG, "c".repeat(64)],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.atrasada).toBe(false);
  });
});
