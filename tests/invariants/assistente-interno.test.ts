import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * ASSISTENTE INTERNO NO POSTGRES DE VERDADE (PC-107, migration 9068).
 *
 *   1. As duas tabelas são só do servidor (controle positivo: as linhas existem).
 *   2. A fatia: porcentagem do plano sobre a franquia, somando só o que desconta,
 *      só desta empresa e só deste ciclo; sem franquia, limite nulo.
 *   3. O expurgo respeita o piso e nunca apaga o pedido mandado ao time.
 */

if (!process.env.TEST_DB_CONTAINER) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${Number(process.env.TEST_DB_PORT ?? 54329)}/postgres`,
  max: 3,
});

const P = "90680000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const OUTRA = `${P}-0000000000b2`;
const PESSOA = `${P}-0000000000e5`;
const PLANO = `${P}-0000000000f1`;

async function como(papel: "anon" | "authenticated" | "service_role", sql: string): Promise<unknown> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${papel}`);
    if (papel === "authenticated") {
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: PESSOA, role: "authenticated" })]);
    }
    return (await c.query(sql)).rows;
  } finally {
    await c.query("rollback");
    c.release();
  }
}

const mensagem = (org: string, tokens: number, desconta: boolean, idade = "0 days") =>
  pool.query(
    `insert into assistente_mensagens (organization_id, user_id, papel, conteudo, tokens, desconta, created_at)
     values ($1, $2, 'assistente', '{"tipo":"texto"}', $3, $4, now() - $5::interval)`,
    [org, PESSOA, tokens, desconta, idade],
  );
const pedido = (status: string, idade: string) =>
  pool.query(
    `insert into assistente_pedidos (organization_id, user_id, tipo, status, acao, desenho, created_at)
     values ($1, $2, 'mover_card', $3, '{}', '{}', now() - $4::interval)`,
    [ORG, PESSOA, status, idade],
  );
const fatia = async (org: string) =>
  (await pool.query<{ limite: string | null; usados: string }>(`select * from fn_fatia_do_assistente($1)`, [org])).rows[0]!;

beforeAll(async () => {
  await pool.query(`insert into auth.users (id, email) values ($1, 'assistente-inv@example.com') on conflict (id) do nothing`, [PESSOA]);
  for (const [id, slug] of [[ORG, "inv-assist-a"], [OUTRA, "inv-assist-b"]]) {
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name) values ($1, $2, 'A LTDA', 'A') on conflict (id) do nothing`,
      [id, slug],
    );
  }
  await pool.query(`insert into user_organizations (user_id, organization_id, role) values ($1, $2, 'admin') on conflict do nothing`, [PESSOA, ORG]);
  await mensagem(ORG, 1000, true);
  await pedido("proposto", "0 days");
});

afterAll(async () => {
  await pool.end();
});

describe("assistente interno (9068)", () => {
  it("⭐ só o service_role: anon e o admin da organização não leem nem escrevem", async () => {
    for (const tabela of ["assistente_mensagens", "assistente_pedidos"]) {
      const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from ${tabela} where organization_id = $1`, [ORG]);
      expect(rows[0]!.n, tabela).toBeGreaterThan(0);
      for (const papel of ["anon", "authenticated"] as const) {
        await expect(como(papel, `select * from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `delete from ${tabela}`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `update ${tabela} set created_at = now()`)).rejects.toThrow(/permission denied/);
        await expect(como(papel, `insert into ${tabela} (organization_id) values ('${ORG}')`)).rejects.toThrow(/permission denied/);
      }
      expect(await como("service_role", `select 1 as um from ${tabela} limit 1`)).toEqual([{ um: 1 }]);
    }
  });

  it("⭐ as duas funções não são alcançáveis pela REST", async () => {
    for (const papel of ["anon", "authenticated"] as const) {
      await expect(como(papel, `select * from fn_fatia_do_assistente('${ORG}')`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `select fn_expurgar_conversa_do_assistente(45, 10)`)).rejects.toThrow(/permission denied/);
    }
  });

  it("a fatia: só o que desconta, só desta empresa; sem franquia o limite é nulo", async () => {
    await mensagem(ORG, 500, false);
    await mensagem(OUTRA, 9000, true);
    expect(await fatia(ORG)).toEqual({ limite: null, usados: "1000" });

    // O módulo de cobrança ligado é o que faz a franquia do plano valer.
    await pool.query(
      `insert into cobranca_planos (id, nome, preco_cents, moeda, intervalo, franquia_tokens) values ($1, 'Inv', 50000, 'BRL', 'mes', 70000000)`,
      [PLANO],
    );
    await pool.query(
      `insert into cobranca_assinaturas (organization_id, plano_id, estado, periodo_pago_desde, proximo_vencimento)
       values ($1, $2, 'ativa', now() - interval '3 days', now() + interval '27 days')`,
      [ORG, PLANO],
    );
    await mensagem(ORG, 777, true, "10 days"); // ciclo anterior
    const antes = (await pool.query<{ valor: string }>(`select valor from platform_config where chave = 'MODULO_COBRANCA'`)).rows[0]?.valor;
    await pool.query(
      `insert into platform_config (chave, valor) values ('MODULO_COBRANCA', 'ligado')
       on conflict (chave) do update set valor = excluded.valor`,
    );
    try {
      expect(await fatia(ORG)).toEqual({ limite: "7000000", usados: "1000" });
    } finally {
      if (antes === undefined) await pool.query(`delete from platform_config where chave = 'MODULO_COBRANCA'`);
      else await pool.query(`update platform_config set valor = $1 where chave = 'MODULO_COBRANCA'`, [antes]);
    }

    await expect(pool.query(`update cobranca_planos set assistente_pct = 51 where id = $1`, [PLANO])).rejects.toThrow(/assistente_pct/);
  });

  it("⭐ o expurgo respeita o piso de 35 dias e deixa o pedido mandado ao time", async () => {
    await pedido("feito", "40 days");
    await pedido("enviado", "400 days");
    await mensagem(ORG, 1, true, "34 days");
    await mensagem(ORG, 1, true, "36 days");
    // Pedir 1 dia não fura o piso: some a de 36 e o pedido feito; a de 34 fica.
    await pool.query(`select fn_expurgar_conversa_do_assistente(1, 1000)`);
    const { rows } = await pool.query<{ velhas: number; feitos: number; do_time: number }>(
      `select (select count(*)::int from assistente_mensagens where organization_id = $1 and created_at < now() - interval '30 days') as velhas,
              (select count(*)::int from assistente_pedidos where organization_id = $1 and status = 'feito') as feitos,
              (select count(*)::int from assistente_pedidos where organization_id = $1 and status = 'enviado') as do_time`,
      [ORG],
    );
    expect(rows[0]).toEqual({ velhas: 1, feitos: 0, do_time: 1 });
  });
});
