import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * 9060 + 9064 contra o Postgres do baseline: `user_recovery_codes` é só do servidor,
 * e a chave da agência não nasce nem vira de uma sessão de usuário.
 */
const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 2,
});

const ORG = "9064aaaa-0000-4000-8000-000000000001";
const DONO = "9064aaaa-0000-4000-8000-0000000000d0";
const ADMIN = "9064aaaa-0000-4000-8000-0000000000a1";
const HASH = `\\x${"ab".repeat(32)}`;

/** Roda como um papel do PostgREST, dentro de transação sempre desfeita. */
async function como<T>(papel: string, sub: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${papel}`);
    if (sub) await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub, role: papel })]);
    return await fn(c);
  } finally {
    await c.query("rollback");
    c.release();
  }
}

const novoToken = (c: pg.PoolClient, nome: string, scopes: string[], criadaPor: string) =>
  c.query<{ id: string }>(
    `insert into public.api_tokens (organization_id, created_by, name, prefix, token_hash, scopes, ips_permitidos)
     values ($1, $2, $3, 'dsk_9064', $4::bytea, $5::jsonb, '{160.79.104.0/21}') returning id`,
    [ORG, criadaPor, nome, HASH, JSON.stringify(scopes)],
  );

beforeAll(async () => {
  await pool.query(`insert into organizations (id, slug, legal_name, display_name) values ($1, 'rec-9064', 'R9064', 'R9064')`, [ORG]);
  await pool.query(`insert into auth.users (id, email) values ($1, 'dono-9064@invariant.test'), ($2, 'admin-9064@invariant.test')`, [DONO, ADMIN]);
  await pool.query(`insert into user_organizations (organization_id, user_id, role, accepted_at) values ($1, $2, 'admin', now())`, [ORG, ADMIN]);
  await pool.query(`insert into platform_admins (user_id, granted_by, scope, mfa_required, reason) values ($1, $1, 'full', false, '9064')`, [DONO]);
});

afterAll(async () => {
  await pool.end();
});

describe("9064 — o código de recuperação é só do servidor", () => {
  for (const papel of ["authenticated", "anon"] as const) {
    it(`${papel} não lê nem escreve`, async () => {
      const sub = papel === "authenticated" ? ADMIN : null;
      await expect(como(papel, sub, (c) => c.query(`select code_hash from public.user_recovery_codes`))).rejects.toThrow(/permission denied/);
      await expect(
        como(papel, sub, (c) => c.query(`insert into public.user_recovery_codes (user_id, code_hash) values ($1, $2::bytea)`, [ADMIN, HASH])),
      ).rejects.toThrow(/permission denied/);
    });
  }

  it("o servidor grava, e o hash guardado tem os 32 bytes do sha256", async () => {
    const r = await como("service_role", null, (c) =>
      c.query(`insert into public.user_recovery_codes (user_id, code_hash) values ($1, $2::bytea) returning length(code_hash) as n`, [ADMIN, HASH]),
    );
    expect(r.rows[0].n).toBe(32);
  });
});

describe("9064 — a limpeza dos códigos antigos acontece uma vez só", () => {
  const MIGRATION = readFileSync(
    join(process.cwd(), "supabase/migrations/20261222093000_9064_codigo_de_recuperacao_so_no_servidor.sql"),
    "utf8",
  );
  const contar = async (c: pg.PoolClient) =>
    Number((await c.query(`select count(*) as n from public.user_recovery_codes where user_id = $1`, [ADMIN])).rows[0].n);
  const gravar = (c: pg.PoolClient) =>
    c.query(`insert into public.user_recovery_codes (user_id, code_hash) values ($1, $2::bytea)`, [ADMIN, HASH]);

  it("apaga na primeira aplicação e preserva os novos ao reaplicar, mesmo se o GRANT voltar", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      // O estado de quem ainda não recebeu a 9064.
      await c.query(`comment on table public.user_recovery_codes is null`);
      await gravar(c);
      await c.query(MIGRATION);
      expect(await contar(c)).toBe(0);
      await gravar(c);
      // Restaurar um backup em projeto novo devolve o privilégio padrão do Supabase.
      await c.query(`grant all on public.user_recovery_codes to anon, authenticated`);
      await c.query(MIGRATION);
      expect(await contar(c)).toBe(1);
      const { rows } = await c.query(`select has_table_privilege('authenticated', 'public.user_recovery_codes', 'SELECT') as le`);
      expect(rows[0].le).toBe(false);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});

describe("9060 — a chave da agência não sai de sessão de usuário", () => {
  it("nem o admin do escritório nem o próprio dono criam pela sessão", async () => {
    await expect(como("authenticated", ADMIN, (c) => novoToken(c, "operador-admin", ["agencia:admin"], DONO))).rejects.toThrow(/servidor da instalação/);
    await expect(como("authenticated", DONO, (c) => novoToken(c, "operador-admin", ["agencia:admin"], DONO))).rejects.toThrow();
  });

  it("um token comum da sessão não é promovido por UPDATE", async () => {
    await expect(
      como("authenticated", ADMIN, async (c) => {
        // Com validade: sem ela a chave da empresa nem nasce (9066).
        const { rows } = await c.query(
          `insert into public.api_tokens (organization_id, created_by, name, prefix, token_hash, scopes, expires_at)
           values ($1, $2, 'comum', 'dsk_comum', $3, '["mcp:read"]', now() + interval '30 days') returning id`,
          [ORG, ADMIN, HASH],
        );
        await c.query(`update public.api_tokens set scopes = '["agencia:admin"]', name = 'operador-admin', created_by = $2 where id = $1`, [rows[0]!.id, DONO]);
      }),
    ).rejects.toThrow(/não pode ser alterada/);
  });

  it("controle: o servidor cria", async () => {
    const r = await como("service_role", null, (c) => novoToken(c, "operador-admin", ["agencia:admin"], DONO));
    expect(r.rowCount).toBe(1);
  });
});
