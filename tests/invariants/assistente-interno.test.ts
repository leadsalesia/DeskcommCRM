import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * ASSISTENTE INTERNO NO POSTGRES DE VERDADE (PC-107, migration 9068).
 *
 *   1. As duas tabelas são só do servidor (controle positivo: as linhas existem).
 *   2. A fatia: porcentagem do plano sobre a franquia, com pedidos e dúvidas em
 *      contas separadas, só desta empresa e só deste ciclo; sem franquia, limite nulo.
 *   3. O gasto do assistente nunca entra na conta que PARA o atendimento, e entra na
 *      franquia do plano que continua.
 *   4. O texto da conversa some em 15 dias; a linha, com a conta de tokens, respeita o
 *      piso de 35; o pedido mandado ao time fica 180.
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
  (await pool.query<{ limite: string | null; usados: string; duvidas: string; teto_em_dinheiro: boolean }>(`select * from fn_fatia_do_assistente($1)`, [org])).rows[0]!;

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
      await expect(como(papel, `select fn_tokens_que_contam('${ORG}', now())`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `select fn_tokens_de_ia_do_ciclo('${ORG}')`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `select fn_credito_em_tokens_disponivel('${ORG}')`)).rejects.toThrow(/permission denied/);
      await expect(como(papel, `select fn_excedente_de_tokens_do_ciclo('${ORG}')`)).rejects.toThrow(/permission denied/);
    }
  });

  it("⭐ a fatia e a conta que para: só desta empresa e deste ciclo; o assistente nunca para o atendimento", async () => {
    await mensagem(ORG, 500, false);
    await mensagem(OUTRA, 9000, true);
    expect(await fatia(ORG)).toEqual({ limite: null, usados: "1000", duvidas: "500", teto_em_dinheiro: false });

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
      expect(await fatia(ORG)).toEqual({ limite: "7000000", usados: "1000", duvidas: "500", teto_em_dinheiro: false });

      const gasto = (purpose: string, tokens: number, idade: string) =>
        pool.query(
          `insert into llm_calls (organization_id, purpose, provider, model, status, input_tokens, output_tokens, created_at)
           values ($1, $2, 'anthropic', 'x', 'ok', $3, 0, now() - $4::interval)`,
          [ORG, purpose, tokens, idade],
        );
      const contas = async () =>
        (
          await pool.query<{ usados: string; credito: string; excedente: string }>(
            `select fn_tokens_de_ia_do_ciclo($1) as usados, fn_credito_em_tokens_disponivel($1) as credito, fn_excedente_de_tokens_do_ciclo($1, 1) as excedente`,
            [ORG],
          )
        ).rows[0]!;
      // Ciclo passado: franquia toda no atendimento, 5 mi do assistente, e 8 mi comprados.
      await pool.query(
        `insert into ia_creditos (organization_id, origem, status, tokens, preco_cents, pago_em, vence_em)
         values ($1, 'compra', 'pago', 8000000, 100, now() - interval '20 days', now() + interval '40 days')`,
        [ORG],
      );
      await gasto("agent_turn", 70_000_000, "15 days");
      await gasto("assistente_interno", 5_000_000, "15 days");
      // Neste ciclo.
      await gasto("agent_turn", 1_000_000, "1 day");
      await gasto("assistente_interno", 400_000, "1 day");

      await pool.query(`update cobranca_planos set ia_para_no_limite = true where id = $1`, [PLANO]);
      expect(await contas()).toEqual({ usados: "1000000", credito: "8000000", excedente: "0" });
      await pool.query(`update cobranca_planos set ia_para_no_limite = false where id = $1`, [PLANO]);
      expect(await contas()).toEqual({ usados: "1400000", credito: "3000000", excedente: "0" });

      // Limite em dinheiro que PARA a IA: o assistente não roda, porque o gasto dele contaria lá.
      for (const [modo, para] of [["avisar", false], ["bloquear", true]] as const) {
        await pool.query(
          `insert into ai_budgets (organization_id, monthly_limit_cents, enforcement_mode) values ($1, 1000, $2)
           on conflict (organization_id) do update set enforcement_mode = excluded.enforcement_mode`,
          [ORG, modo],
        );
        expect((await fatia(ORG)).teto_em_dinheiro, modo).toBe(para);
      }
      await pool.query(`delete from ai_budgets where organization_id = $1`, [ORG]);
      await pool.query(`update cobranca_planos set franquia_tokens = null, teto_ia_usd_cents = 5000 where id = $1`, [PLANO]);
      expect(await fatia(ORG)).toMatchObject({ limite: null, teto_em_dinheiro: true });
    } finally {
      if (antes === undefined) await pool.query(`delete from platform_config where chave = 'MODULO_COBRANCA'`);
      else await pool.query(`update platform_config set valor = $1 where chave = 'MODULO_COBRANCA'`, [antes]);
    }

    await expect(pool.query(`update cobranca_planos set assistente_pct = 51 where id = $1`, [PLANO])).rejects.toThrow(/assistente_pct/);
  });

  it("⭐ o texto some em 15 dias, a linha respeita o piso de 35 e o pedido ao time fica 180", async () => {
    await pedido("feito", "14 days");
    await pedido("feito", "16 days");
    await pedido("enviado", "170 days");
    await pedido("respondido", "190 days");
    for (const [tokens, idade] of [[14, "14 days"], [16, "16 days"], [34, "34 days"], [36, "36 days"]] as const) await mensagem(ORG, tokens, true, idade);
    // Pedir 1 dia não fura o piso: some só a linha de 36.
    await pool.query(`select fn_expurgar_conversa_do_assistente(1, 1000)`);
    const { rows } = await pool.query<{ tokens: number; tipo: string }>(
      `select tokens, conteudo ->> 'tipo' as tipo from assistente_mensagens where organization_id = $1 and tokens in (14, 16, 34, 36) order by tokens`,
      [ORG],
    );
    expect(rows).toEqual([{ tokens: 14, tipo: "texto" }, { tokens: 16, tipo: "apagada" }, { tokens: 34, tipo: "apagada" }]);
    const { rows: pedidos } = await pool.query<{ status: string; n: number }>(
      `select status, count(*)::int as n from assistente_pedidos where organization_id = $1 and status <> 'proposto' group by 1 order by 1`,
      [ORG],
    );
    expect(pedidos).toEqual([{ status: "enviado", n: 1 }, { status: "feito", n: 1 }]);
    // Nada mais a fazer: a segunda rodada não toca em linha nenhuma.
    expect((await pool.query<{ n: number }>(`select fn_expurgar_conversa_do_assistente(1, 1000) as n`)).rows[0]!.n).toBe(0);
  });

  it("enquete: a coluna nasce falsa, então a campanha que já existe continua campanha", async () => {
    const { rows } = await pool.query<{ so_postagem: boolean }>(
      `insert into enquetes_do_grupo (organization_id, codigo, pergunta, opcoes) values ($1, 'campanha', 'Quer?', '[{"valor":"Sim"}]') returning so_postagem`,
      [ORG],
    );
    expect(rows[0]).toEqual({ so_postagem: false });
  });
});
