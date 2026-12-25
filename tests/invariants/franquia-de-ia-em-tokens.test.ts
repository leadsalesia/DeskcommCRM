import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { SQL_TETO_DO_PLANO } from "@/lib/agent-engine/edge/llm/orcamento";

/**
 * A FRANQUIA DE IA EM TOKENS CONTRA O POSTGRES DE VERDADE (migration 9054).
 *
 *   1. As quatro funções novas são só do servidor: anon e o admin da própria
 *      organização recebem `permission denied`.
 *   2. O ciclo começa no dia do PAGAMENTO (`periodo_pago_desde`), não no dia 1º:
 *      token gasto antes do início do período pago não conta.
 *   3. O statement REAL do gate (`SQL_TETO_DO_PLANO`): com franquia, teto e gasto
 *      saem em tokens e `em_tokens` é verdadeiro; o crédito em tokens soma à
 *      franquia quando ela já acabou. Sem franquia, a régua em dólar de antes.
 *   4. Pacote e crédito precisam de uma unidade (dólar ou tokens).
 */

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const P = "90540000-0000-4000-8000";
const ORG = `${P}-0000000000a1`;
const ORG_DOLAR = `${P}-0000000000b2`;
const PLANO_TOKENS = `${P}-0000000000c3`;
const PLANO_DOLAR = `${P}-0000000000d4`;
const ADMIN_DA_ORG = `${P}-0000000000e5`;
let moduloAntes: string | null = null;

async function como(papel: "anon" | "authenticated", sql: string): Promise<unknown> {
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

async function teto(org: string): Promise<{ teto: number | null; gasto: number | null; em_tokens: boolean | null }> {
  const { rows } = await pool.query<{ teto: string | null; gasto: string | null; em_tokens: boolean | null }>(SQL_TETO_DO_PLANO, [
    org,
    "ia_usd_cents",
  ]);
  const r = rows[0]!;
  return { teto: r.teto === null ? null : Number(r.teto), gasto: r.gasto === null ? null : Number(r.gasto), em_tokens: r.em_tokens };
}

async function chamada(org: string, entrada: number, saida: number, haDias: number): Promise<void> {
  await pool.query(
    `insert into llm_calls (organization_id, purpose, provider, model, input_tokens, output_tokens, cost_cents, latency_ms, created_at)
     values ($1, 'agent_turn', 'anthropic', 'claude-sonnet-4', $2, $3, 1, 100, now() - make_interval(days => $4))`,
    [org, entrada, saida, haDias],
  );
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name, settings) values
       ($1, 'inv-franquia-tokens-a', 'Tokens A LTDA', 'Tokens A', '{}'::jsonb),
       ($2, 'inv-franquia-tokens-b', 'Tokens B LTDA', 'Tokens B', '{}'::jsonb)
     on conflict (id) do nothing`,
    [ORG, ORG_DOLAR],
  );
  await pool.query(
    `insert into cobranca_planos (id, nome, preco_cents, intervalo, teto_ia_usd_cents, franquia_tokens, oferece_credito_ia) values
       ($1, 'Em tokens', 70000, 'mes', 9100, 1000, true),
       ($2, 'Em dólar', 70000, 'mes', 5000, null, true)
     on conflict (id) do nothing`,
    [PLANO_TOKENS, PLANO_DOLAR],
  );
  await pool.query(
    `insert into cobranca_assinaturas (organization_id, plano_id, estado, trial_ate, periodo_pago_desde, proximo_vencimento) values
       ($1, $3, 'trial', now() + interval '14 days', now() - interval '12 days', now() + interval '18 days'),
       ($2, $4, 'trial', now() + interval '14 days', now() - interval '12 days', now() + interval '18 days')
     on conflict (organization_id) do nothing`,
    [ORG, ORG_DOLAR, PLANO_TOKENS, PLANO_DOLAR],
  );
  const { rows: antes } = await pool.query<{ valor: string }>(`select valor from platform_config where chave = 'MODULO_COBRANCA'`);
  moduloAntes = antes[0]?.valor ?? null;
  await pool.query(
    `insert into platform_config (chave, valor) values ('MODULO_COBRANCA', 'ligado')
     on conflict (chave) do update set valor = excluded.valor`,
  );
});

afterAll(async () => {
  if (moduloAntes === null) await pool.query(`delete from platform_config where chave = 'MODULO_COBRANCA'`);
  else await pool.query(`update platform_config set valor = $1 where chave = 'MODULO_COBRANCA'`, [moduloAntes]);
  await pool.end();
});

describe("franquia de IA em tokens (9054)", () => {
  it("⭐ as funções novas são só do servidor", async () => {
    for (const papel of ["anon", "authenticated"] as const) {
      for (const fn of [
        "fn_inicio_do_ciclo_de_ia",
        "fn_tokens_de_ia_do_ciclo",
        "fn_franquia_de_tokens_do_plano",
        "fn_credito_em_tokens_disponivel",
        "fn_ia_para_no_limite",
        "fn_excedente_de_tokens_do_ciclo",
      ]) {
        await expect(como(papel, `select public.${fn}('${ORG}')`), `${papel} ${fn}`).rejects.toThrow(/permission denied/);
      }
    }
  });

  it("⭐ o ciclo começa no dia do pagamento: token gasto antes dele não conta", async () => {
    await chamada(ORG, 500, 100, 13); // antes do período pago
    await chamada(ORG, 300, 50, 5);
    await chamada(ORG, 400, 50, 1);
    const { rows } = await pool.query<{ inicio_ok: boolean; tokens: string }>(
      `select public.fn_inicio_do_ciclo_de_ia($1) = (select periodo_pago_desde from cobranca_assinaturas where organization_id = $1) as inicio_ok,
              public.fn_tokens_de_ia_do_ciclo($1)::text as tokens`,
      [ORG],
    );
    expect(rows[0]!.inicio_ok).toBe(true);
    expect(Number(rows[0]!.tokens)).toBe(800);
  });

  it("⭐ o gate em tokens: abaixo da franquia segue; acima, o crédito em tokens soma", async () => {
    expect(await teto(ORG)).toEqual({ teto: 1000, gasto: 800, em_tokens: true });
    await chamada(ORG, 400, 0, 0);
    expect(await teto(ORG)).toEqual({ teto: 1000, gasto: 1200, em_tokens: true });
    await pool.query(
      `insert into ia_creditos (organization_id, origem, status, preco_cents, ia_usd_cents, tokens, pago_em, vence_em)
       values ($1, 'compra', 'pago', 39000, null, 5000, now() - interval '1 day', now() + interval '1 month')`,
      [ORG],
    );
    expect(await teto(ORG)).toEqual({ teto: 6000, gasto: 1200, em_tokens: true });
  });

  it("⭐ 9067: plano que não para sai sem teto no gate e volta a parar quando muda", async () => {
    const parar = (v: boolean) => pool.query(`update cobranca_planos set ia_para_no_limite = $2 where id = $1`, [PLANO_TOKENS, v]);
    const item = `select status from agent_inbox_items where organization_id = $1 and ref_kind = 'plano'`;
    await pool.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, body, status, ref_kind) values ($1, 'budget_exceeded', 'critical', 't', 'b', 'open', 'plano')`,
      [ORG],
    );
    await parar(false);
    expect(await teto(ORG)).toEqual({ teto: null, gasto: null, em_tokens: true });
    // O aviso "as conversas foram para a equipe" perdeu a razão e fecha.
    expect((await pool.query(item, [ORG])).rows).toEqual([{ status: "resolved" }]);
    await parar(true);
    expect(await teto(ORG)).toMatchObject({ em_tokens: true, gasto: 1200 });
  });

  it("⭐ 9067: o excedente desconta a franquia e o crédito, no ciclo atual e no anterior", async () => {
    const excedente = async (org: string, atras: number) =>
      (await pool.query<{ n: string | null }>(`select public.fn_excedente_de_tokens_do_ciclo($1, $2)::text as n`, [org, atras])).rows[0]!.n;
    // Atual: 1.200 usados, 1.000 de franquia, 5.000 comprados.
    expect(await excedente(ORG, 0)).toBe("0");
    await pool.query(`update ia_creditos set tokens = 150 where organization_id = $1`, [ORG]);
    expect(await excedente(ORG, 0)).toBe("50");
    // Anterior: 600 da primeira chamada (dentro da franquia) e mais 2.000.
    await chamada(ORG, 2000, 0, 20);
    expect(await excedente(ORG, 1)).toBe("1600");
    expect(await excedente(ORG, 0)).toBe("50");
    expect(await excedente(ORG_DOLAR, 0)).toBeNull();
  });

  it("⭐ pagamento antecipado (início no futuro): o ciclo volta em meses inteiros, nunca para o dia 1º", async () => {
    await pool.query(
      `update cobranca_assinaturas set periodo_pago_desde = now() + interval '5 days', proximo_vencimento = now() + interval '36 days'
        where organization_id = $1`,
      [ORG_DOLAR],
    );
    const { rows } = await pool.query<{ ok: boolean }>(
      `select public.fn_inicio_do_ciclo_de_ia($1)
                = (select periodo_pago_desde from cobranca_assinaturas where organization_id = $1) - interval '1 month' as ok`,
      [ORG_DOLAR],
    );
    expect(rows[0]!.ok).toBe(true);
  });

  it("período vencido: o ciclo avança em meses inteiros até o atual", async () => {
    await pool.query(
      `update cobranca_assinaturas set periodo_pago_desde = now() - interval '100 days', proximo_vencimento = now() - interval '70 days'
        where organization_id = $1`,
      [ORG_DOLAR],
    );
    const { rows } = await pool.query<{ ok: boolean }>(
      `select public.fn_inicio_do_ciclo_de_ia($1) between now() - interval '1 month' and now() as ok`,
      [ORG_DOLAR],
    );
    expect(rows[0]!.ok).toBe(true);
  });

  it("sem franquia, a régua em dólar de antes", async () => {
    const lido = await teto(ORG_DOLAR);
    expect(lido.teto).toBe(5000);
    expect(lido.em_tokens).toBe(false);
  });

  it("pacote e crédito precisam de uma unidade", async () => {
    await expect(pool.query(`insert into cobranca_pacotes_credito_ia (nome, preco_cents, ia_usd_cents, tokens) values ('x', 10000, null, null)`)).rejects.toThrow(
      /uma_unidade/,
    );
    await expect(
      pool.query(`insert into ia_creditos (organization_id, origem, status, preco_cents, ia_usd_cents, tokens) values ($1, 'compra', 'pendente', 10000, null, null)`, [ORG]),
    ).rejects.toThrow(/uma_unidade/);
  });
});
