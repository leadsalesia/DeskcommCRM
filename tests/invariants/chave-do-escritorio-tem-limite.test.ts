/**
 * O BANCO recusa a chave de API ampla criada pelo escritório (PC-105, 9066).
 *
 * A rota já recusa, mas `api_tokens` aceita escrita do admin da empresa pela
 * própria sessão (policy `api_tokens_admin_write`): sem o gatilho, bastava falar
 * com a REST. Contra Postgres real, como a sessão de cada pessoa.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PORTA = process.env.TEST_DB_PORT ?? "54329";
const pool = new pg.Pool({ connectionString: `postgres://postgres:postgres@127.0.0.1:${PORTA}/postgres`, max: 2 });

const ORG = "90660000-0000-4000-8000-000000000001";
const ADMIN = "90660000-0000-4000-8000-000000000002";
const DONO = "90660000-0000-4000-8000-000000000003";

const AMPLA = ["mcp:read", "mcp:write", "role:admin", "config:write"];
const ATENDENTE = ["mcp:read", "mcp:write", "leads:write", "messages:write"];
let n = 0;

type Erro = { code?: string; message: string } | null;

/** Roda `sql` como a pessoa (ou como o servidor, com `null`) e desfaz tudo. */
async function como(pessoa: string | null, passos: Array<[string, unknown[]]>): Promise<Erro> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    if (pessoa) {
      await c.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: pessoa, role: "authenticated" }),
      ]);
      await c.query("set local role authenticated");
    } else {
      await c.query("set local role service_role");
    }
    for (const [sql, params] of passos) await c.query(sql, params);
    return null;
  } catch (e) {
    const err = e as { code?: string; message: string };
    return { code: err.code, message: err.message };
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

const criar = (autor: string, escopos: unknown, dias: number | null): [string, unknown[]] => [
  `insert into public.api_tokens (organization_id, created_by, name, prefix, token_hash, scopes, expires_at)
   values ($1, $2, $3, $4, decode(md5(random()::text), 'hex'), $5::jsonb,
           case when $6::int is null then null else now() + make_interval(days => $6::int) end)`,
  [ORG, autor, `limite-${++n}`, `dsk_l${n}`, JSON.stringify(escopos), dias],
];

beforeAll(async () => {
  await pool.query(`delete from public.api_tokens where organization_id = $1`, [ORG]);
  await pool.query(`delete from public.user_organizations where organization_id = $1`, [ORG]);
  await pool.query(`delete from public.organizations where id = $1`, [ORG]);
  await pool.query(`delete from public.platform_admins where user_id = $1`, [DONO]);
  await pool.query(`delete from auth.users where id in ($1, $2)`, [ADMIN, DONO]);
  await pool.query(
    `insert into auth.users (id, email) values ($1, 'admin-9066@invariant.test'), ($2, 'dono-9066@invariant.test')`,
    [ADMIN, DONO],
  );
  await pool.query(
    `insert into public.organizations (id, slug, legal_name, display_name) values ($1, 'limite-9066', 'Limite', 'Limite')`,
    [ORG],
  );
  await pool.query(
    `insert into public.user_organizations (user_id, organization_id, role, accepted_at)
     values ($1, $3, 'admin', now()), ($2, $3, 'admin', now())`,
    [ADMIN, DONO, ORG],
  );
  await pool.query(`insert into public.platform_admins (user_id, scope, granted_by, reason) values ($1, 'full', $1, 'invariante')`, [DONO]);
});

afterAll(async () => {
  await pool.end();
});

describe("chave criada pelo admin do escritório", () => {
  it("controle: permissões de atendente com validade passam", async () => {
    expect(await como(ADMIN, [criar(ADMIN, ATENDENTE, 90)])).toBeNull();
  });

  it.each([
    ["poder de administrador", AMPLA],
    ["poder de gerente", ["mcp:read", "role:manager"]],
    ["configuração da IA", ["config:read"]],
    ["em nome de outra pessoa", ["messages:write", "messages:on_behalf"]],
    ["log de auditoria", ["audit:read"]],
    ["permissão que ainda não existe", ["mcp:read", "nova:coisa"]],
    ["lista que não é lista", { mcp: "read" }],
  ])("recusa %s", async (_nome, escopos) => {
    expect((await como(ADMIN, [criar(ADMIN, escopos, 30)]))?.code).toBe("42501");
  });

  it("recusa sem validade e acima de 90 dias", async () => {
    expect((await como(ADMIN, [criar(ADMIN, ATENDENTE, null)]))?.message).toContain("90 dias");
    expect((await como(ADMIN, [criar(ADMIN, ATENDENTE, 120)]))?.message).toContain("90 dias");
  });

  it("assinar com o nome de quem administra a instalação não abre a porta", async () => {
    expect((await como(ADMIN, [criar(DONO, AMPLA, 30)]))?.code).toBe("42501");
  });

  it("depois de criada: revoga, mas não ganha permissão, prazo nem volta de revogada", async () => {
    const nova = criar(ADMIN, ATENDENTE, 30);
    const alvo = `where organization_id = '${ORG}'`;
    const revogar: [string, unknown[]] = [`update public.api_tokens set revoked_at = now() ${alvo}`, []];
    expect(await como(ADMIN, [nova, revogar])).toBeNull();
    for (const set of [`scopes = '["role:admin"]'::jsonb`, "expires_at = null"]) {
      expect((await como(ADMIN, [criar(ADMIN, ATENDENTE, 30), [`update public.api_tokens set ${set} ${alvo}`, []]]))?.code).toBe("42501");
    }
    expect(
      (await como(ADMIN, [criar(ADMIN, ATENDENTE, 30), revogar, [`update public.api_tokens set revoked_at = null ${alvo}`, []]]))?.message,
    ).toContain("não volta");
  });
});

describe("quem fica de fora do limite", () => {
  it("quem administra a instalação cria a chave ampla, sem validade", async () => {
    expect(await como(DONO, [criar(DONO, AMPLA, null)])).toBeNull();
  });

  it("o servidor cria a chave efêmera da IA e revoga", async () => {
    expect(
      await como(null, [
        criar(ADMIN, ["mcp:read", "mcp:write", "actor:ai_agent", "role:ai_operator"], 1),
        [`update public.api_tokens set revoked_at = now() where organization_id = $1`, [ORG]],
      ]),
    ).toBeNull();
  });
});
