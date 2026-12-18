import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * ÁUDIO PRONTO NO POSTGRES DE VERDADE (PC-084, migration 9057).
 *
 *   1. As duas tabelas são só do servidor: anon e o admin da própria organização
 *      (JWT) recebem `permission denied` em SELECT, INSERT, UPDATE e DELETE — com
 *      as linhas da própria organização existindo (controle positivo).
 *   2. Nem o service_role apaga: fala se desativa, não se apaga.
 *   3. A busca do turno (`lib/voz/servidor.ts`, `falaParaATurno`) só acha a fala
 *      ATIVA da própria organização pelo hash; a mesma frase da vizinha não vale.
 *   4. A forma: hash de 64 hex, frase única por organização.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90570000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const VIZINHA = `${P}-0000000000a2`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
const HASH = "a".repeat(64);
const HASH_INATIVO = "b".repeat(64);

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

/** A MESMA busca do turno. Se ela mudar lá, muda aqui — o par é o teste. */
async function doTurno(org: string, hash: string) {
  const { rows } = await pool.query<{ id: string }>(
    `select id, frase_hash, storage_path, mime, bytes from ai_audios_prontos
      where organization_id = $1 and frase_hash = $2 and ativo = true`,
    [org, hash],
  );
  return rows;
}

const FALA = (org: string, hash: string, ativo = true) =>
  `('${org}', 'Oi, tudo certo?', '${hash}', '${org}/_audios_prontos/${hash}.ogg', 1000, 15, 'voz', 'eleven_multilingual_v2', ${ativo})`;

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings)
     values ($1, 'inv-audio-a', 'Audio A LTDA', 'Audio A', '{"audio_pronto":{"ligado":true}}'::jsonb),
            ($2, 'inv-audio-b', 'Audio B LTDA', 'Audio B', '{}'::jsonb)
     on conflict (id) do nothing`,
    [ORG, VIZINHA],
  );
  await pool.query(
    `insert into ai_audios_prontos (organization_id, texto, frase_hash, storage_path, bytes, caracteres, voice_id, model_id, ativo)
     values ${FALA(ORG, HASH)}, ${FALA(ORG, HASH_INATIVO, false)}, ${FALA(VIZINHA, HASH)}`,
  );
  await pool.query(
    `insert into ai_voz_da_organizacao (organization_id, api_key_last4, voice_id) values ($1, '1234', 'voz')`,
    [ORG],
  );
});

afterAll(async () => {
  await pool.end();
});

describe("áudio pronto (9057)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    const { rows } = await pool.query<{ n: number }>(
      `select (select count(*) from ai_audios_prontos where organization_id = $1)
            + (select count(*) from ai_voz_da_organizacao where organization_id = $1) as n`,
      [ORG],
    );
    expect(Number(rows[0]!.n), "controle positivo: as linhas da própria organização existem").toBe(3);
    for (const papel of ["anon", "authenticated"] as const) {
      for (const tabela of ["ai_audios_prontos", "ai_voz_da_organizacao"]) {
        await expect(como(papel, `select * from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `delete from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `update ${tabela} set updated_at = now()`)).rejects.toThrow(/permission denied/);
      }
      await expect(
        como(papel, `insert into ai_voz_da_organizacao (organization_id) values ('${VIZINHA}')`),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("o service_role lê, grava e desativa — e não apaga", async () => {
    await expect(como("service_role", `select id from ai_audios_prontos where organization_id = '${ORG}'`)).resolves.toHaveLength(2);
    await expect(
      como("service_role", `update ai_audios_prontos set ativo = false where organization_id = '${ORG}' returning id`),
    ).resolves.toHaveLength(2);
    await expect(como("service_role", `delete from ai_audios_prontos where organization_id = '${ORG}'`)).rejects.toThrow(/permission denied/);
    await expect(como("service_role", `delete from ai_voz_da_organizacao where organization_id = '${ORG}'`)).rejects.toThrow(/permission denied/);
  });

  it("⭐ a busca do turno: só a fala ativa da própria organização", async () => {
    expect(await doTurno(ORG, HASH)).toHaveLength(1);
    expect(await doTurno(ORG, HASH_INATIVO), "fala desativada não sai").toHaveLength(0);
    const daVizinha = await doTurno(VIZINHA, HASH);
    const daOrg = await doTurno(ORG, HASH);
    expect(daVizinha).toHaveLength(1);
    expect(daVizinha[0]!.id).not.toBe(daOrg[0]!.id);
  });

  it("a forma: hash de 64 hex e frase única por organização", async () => {
    await expect(
      pool.query(
        `insert into ai_audios_prontos (organization_id, texto, frase_hash, storage_path, bytes, caracteres, voice_id, model_id)
         values ('${ORG}', 'x', 'curto', 'p', 1, 1, 'v', 'm')`,
      ),
    ).rejects.toThrow(/ai_audios_prontos_frase_hash_check/);
    await expect(pool.query(`insert into ai_audios_prontos (organization_id, texto, frase_hash, storage_path, bytes, caracteres, voice_id, model_id, ativo) values ${FALA(ORG, HASH)}`)).rejects.toThrow(
      /ai_audios_prontos_frase_unica/,
    );
  });
});
