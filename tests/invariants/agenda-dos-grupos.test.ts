import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * AGENDA DOS GRUPOS NO POSTGRES DE VERDADE (PC-092, migration 9059).
 *
 *   1. As duas tabelas são só do servidor: anon e o admin da própria
 *      organização (JWT) recebem `permission denied` em SELECT, INSERT, UPDATE e
 *      DELETE — com as linhas da própria organização existindo (controle).
 *   2. Nem o service_role apaga: cancelar é `status = 'cancelada'`.
 *   3. A forma: tipo e status em vocabulário fechado; texto OU código da
 *      enquete conforme o tipo; grupo no formato da plataforma; ritmo e janela
 *      coerentes.
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90590000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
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
     values ($1, 'inv-agenda-a', 'Agenda A LTDA', 'Agenda A', '{}'::jsonb) on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into agenda_grupos_config (organization_id, ligada) values ($1, false) on conflict (organization_id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into agenda_grupos_postagens (organization_id, group_chat_id, tipo, texto, enviar_em)
     values ($1, $2, 'texto', 'Bom dia, grupo', now() + interval '1 day')`,
    [ORG, GRUPO],
  );
});

afterAll(async () => {
  await pool.end();
});

describe("agenda dos grupos (9059)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    // Controle positivo: as linhas existem.
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from agenda_grupos_postagens where organization_id = $1`,
      [ORG],
    );
    expect(rows[0]!.n).toBeGreaterThan(0);
    for (const papel of ["anon", "authenticated"] as const) {
      for (const tabela of ["agenda_grupos_config", "agenda_grupos_postagens"]) {
        await expect(como(papel, `select * from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `delete from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `update ${tabela} set updated_at = now()`)).rejects.toThrow(/permission denied/);
      }
      await expect(
        como(
          papel,
          `insert into agenda_grupos_postagens (organization_id, group_chat_id, tipo, texto, enviar_em) values ('${ORG}', '${GRUPO}', 'texto', 'x', now())`,
        ),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("nem o service_role apaga: cancelar é status", async () => {
    await expect(como("service_role", `delete from agenda_grupos_postagens`)).rejects.toThrow(/permission denied/);
    await expect(como("service_role", `delete from agenda_grupos_config`)).rejects.toThrow(/permission denied/);
    await como("service_role", `update agenda_grupos_postagens set status = 'cancelada' where organization_id = '${ORG}'`);
  });

  it("a forma: vocabulário fechado, conteúdo conforme o tipo, grupo da plataforma, ritmo e janela", async () => {
    const inserir = (tipo: string, texto: string | null, codigo: string | null, grupo = GRUPO) =>
      pool.query(
        `insert into agenda_grupos_postagens (organization_id, group_chat_id, tipo, texto, enquete_codigo, enviar_em)
         values ($1, $2, $3, $4, $5, now())`,
        [ORG, grupo, tipo, texto, codigo],
      );
    // Tipo fora do vocabulário: o Postgres confere as constraints em ordem de nome, então quem recusa pode ser qualquer uma das duas.
    await expect(inserir("sticker", "x", null)).rejects.toThrow(/agenda_grupos_postagens_(tipo_check|conteudo)/);
    await expect(inserir("video", "x", null)).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
    await expect(inserir("texto", null, null)).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
    await expect(inserir("enquete", "x", "primeiro-passo")).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
    await expect(inserir("enquete", null, "Código Com Espaço")).rejects.toThrow(/agenda_grupos_postagens_enquete_codigo_check/);
    await expect(inserir("texto", "x", null, "5531999990000@c.us")).rejects.toThrow(/agenda_grupos_postagens_group_chat_id_check/);
    await inserir("enquete", null, "primeiro-passo");
    await expect(
      pool.query(`update agenda_grupos_postagens set status = 'qualquer' where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/agenda_grupos_postagens_status_check/);
    await expect(
      pool.query(`update agenda_grupos_config set ritmo_unidade = 'dia', ritmo_maximo = 6 where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/agenda_grupos_config_ritmo/);
    await pool.query(`update agenda_grupos_config set ritmo_unidade = 'semana', ritmo_maximo = 2 where organization_id = $1`, [ORG]);
    await expect(
      pool.query(`update agenda_grupos_config set janela_inicio = 20, janela_fim = 9 where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/agenda_grupos_config_janela/);
  });

  it("marcar todos nasce falso e nunca nulo (9065)", async () => {
    const { rows } = await pool.query<{ marcar_todos: boolean }>(
      `insert into agenda_grupos_postagens (organization_id, group_chat_id, tipo, texto, enviar_em)
       values ($1, $2, 'texto', 'Sem pedir marcação', now() + interval '1 day') returning marcar_todos`,
      [ORG, GRUPO],
    );
    expect(rows[0]!.marcar_todos).toBe(false);
    await expect(
      pool.query(`update agenda_grupos_postagens set marcar_todos = null where organization_id = $1`, [ORG]),
    ).rejects.toThrow(/null value in column "marcar_todos"/);
  });

  it("abrir e fechar o grupo entram sem conteúdo nenhum, e com conteúdo são recusados (9069)", async () => {
    const inserir = (tipo: string, extra = "", valor = "") =>
      pool.query(
        `insert into agenda_grupos_postagens (organization_id, group_chat_id, tipo, enviar_em${extra}) values ($1, $2, $3, now()${valor})`,
        [ORG, GRUPO, tipo],
      );
    for (const tipo of ["abrir_grupo", "fechar_grupo"]) {
      await inserir(tipo);
      for (const [coluna, valor] of [
        [", texto", ", 'x'"],
        [", legenda", ", 'x'"],
        [", nome_arquivo", ", 'a.jpg'"],
        [", enquete_codigo", ", 'primeiro-passo'"],
        [", midia_path, midia_mime", ", 'a/b', 'image/jpeg'"],
        [", marcar_todos", ", true"],
      ] as const) {
        await expect(inserir(tipo, coluna, valor)).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
      }
    }
    // Os tipos de antes seguem com a mesma exigência.
    await expect(inserir("texto")).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
    await expect(inserir("imagem", ", texto", ", 'x'")).rejects.toThrow(/agenda_grupos_postagens_conteudo/);
  });
});
