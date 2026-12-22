import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * Migration 9062 (PC-096) — `fn_funil_abertura`, contra o Postgres do baseline.
 *
 * O que está em jogo:
 *  - ⭐ quem acabou de CHEGAR na etapa aparece entre os primeiros, mesmo tendo
 *    entrado no fim dela (posição MAX + 1000). Foi o que a medição de 21/12/2026
 *    mostrou: pelos primeiros por posição, 162 cards chegados na semana ficariam
 *    escondidos numa etapa só;
 *  - o total e a soma são da etapa INTEIRA, e não dos cards devolvidos;
 *  - ⭐ SECURITY DEFINER: quem não é da organização recebe NULL, e o atendente em
 *    "só os seus" vê, conta e soma só o que a RLS já deixava;
 *  - contato pessoal fica fora, no card, no total e nos marcadores. (Arquivado o
 *    próprio CHECK da tabela já não deixa existir.)
 */
const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 3 });

const ORG = "90620000-0000-4000-8000-00000000000a";
const OUTRA = "90620000-0000-4000-8000-00000000000b";
const GERENTE = "90620000-1111-4000-8000-000000000001";
const ATENDENTE = "90620000-1111-4000-8000-000000000002";
const DE_FORA = "90620000-1111-4000-8000-000000000003";

interface Moeda { moeda: string; soma: number; com_valor: number; ponderado: number | null }
interface Abertura {
  cards: Array<{ id: string; title: string; stage_id: string; recente_em: string; value_cents: number | null }>;
  etapas: Record<string, { total: number; ultima_posicao: number; moedas: Moeda[] }>;
  marcadores: string[];
  tags_do_negocio: string[];
}

let funil = "";
let sessao = "";
let etapa = "";
let ganho = "";
const ids: Record<string, string> = {};

async function como<T extends Record<string, unknown>>(user: string | null, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(user === null ? "set local role anon" : "set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify(user === null ? { role: "anon" } : { sub: user, role: "authenticated" }),
    ]);
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.query("rollback");
    c.release();
  }
}

async function abrir(user: string, porEtapa = 2, mais: Record<string, number> = {}, incluir: string[] = []) {
  const [l] = await como<{ r: Abertura | null }>(user, `select public.fn_funil_abertura($1, $2, $3, $4) as r`, [
    funil, porEtapa, JSON.stringify(mais), incluir,
  ]);
  return l!.r;
}
const titulos = (a: Abertura | null, stage = etapa) =>
  a!.cards.filter((c) => c.stage_id === stage)
    .sort((x, y) => Date.parse(y.recente_em) - Date.parse(x.recente_em))
    .map((c) => c.title);

async function card(
  titulo: string,
  o: { posicao: number; chegou: string; dono?: string | null; valor?: number | null; moeda?: string; stage?: string;
       tags?: string[]; tagsDoContato?: string[]; pessoal?: boolean },
): Promise<string> {
  const { rows: c } = await pool.query<{ id: string }>(
    `insert into contacts (organization_id, display_name, tags, is_personal) values ($1,$2,$3,$4) returning id`,
    [ORG, `Contato ${titulo}`, o.tagsDoContato ?? [], o.pessoal ?? false],
  );
  ids[`contato:${titulo}`] = c[0]!.id;
  const { rows } = await pool.query<{ id: string }>(
    `insert into crm_leads (organization_id, pipeline_id, stage_id, contact_id, title, position_in_stage, status,
                            owner_user_id, value_cents, currency, tags, source)
     values ($1,$2,$3,$4,$5,$6,'open',$7,$8,$9,$10,'whatsapp') returning id`,
    [ORG, funil, o.stage ?? etapa, c[0]!.id, titulo, o.posicao, o.dono ?? null, o.valor ?? null, o.moeda ?? "BRL", o.tags ?? []],
  );
  const id = rows[0]!.id;
  // `stage_changed_at` é carimbado por gatilho: a data do cenário entra por cima.
  await pool.query(`alter table crm_leads disable trigger user`);
  await pool.query(
    `update crm_leads set created_at = '2026-01-01', stage_changed_at = $2 where id = $1`,
    [id, o.chegou],
  );
  await pool.query(`alter table crm_leads enable trigger user`);
  ids[titulo] = id;
  return id;
}

async function conversa(titulo: string, ultimaDoCliente: string, o: { tags?: string[]; grupo?: boolean; atendente?: string } = {}) {
  await pool.query(
    `insert into conversations (organization_id, contact_id, channel_session_id, status, last_inbound_at, tags, is_group, group_chat_id, assigned_to_user_id)
     values ($1,$2,$3,'open',$4,$5,$6,$7,$8)`,
    [ORG, ids[`contato:${titulo}`], sessao, ultimaDoCliente, o.tags ?? [], o.grupo ?? false, o.grupo ? `g-${titulo}@g.us` : null, o.atendente ?? null],
  );
}

beforeAll(async () => {
  for (const [id, slug] of [[ORG, "org-9062-a"], [OUTRA, "org-9062-b"]] as const) {
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name, settings)
       values ($1,$2::text,$2::text,$2::text, jsonb_build_object('visibility_mode','own'))`,
      [id, slug],
    );
  }
  for (const [org, user, papel] of [[ORG, GERENTE, "manager"], [ORG, ATENDENTE, "agent"], [OUTRA, DE_FORA, "admin"]] as const) {
    await pool.query(`insert into auth.users (id, email) values ($1,$2) on conflict do nothing`, [user, `${user}@invariant.test`]);
    await pool.query(`insert into user_organizations (user_id, organization_id, role, accepted_at) values ($1,$2,$3,now())`, [user, org, papel]);
  }
  sessao = (await pool.query<{ id: string }>(
    `insert into channel_sessions (organization_id, provider, waha_session_name, status, webhook_secret_encrypted)
     values ($1,'waha','sessao-9062','WORKING','\\x00'::bytea) returning id`, [ORG])).rows[0]!.id;
  funil = (await pool.query<{ id: string }>(
    `insert into crm_pipelines (organization_id, name, slug) values ($1,'Funil 9062','funil-9062') returning id`, [ORG])).rows[0]!.id;
  const nova = async (nome: string, pos: number, extra = "") =>
    (await pool.query<{ id: string }>(
      `insert into crm_stages (organization_id, pipeline_id, name, slug, position, is_won, win_probability)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [ORG, funil, nome, nome.toLowerCase(), pos, extra === "ganho", extra === "ganho" ? 100 : 25])).rows[0]!.id;
  etapa = await nova("Atendimento", 1000);
  ganho = await nova("Ganhos", 2000, "ganho");

  // Do primeiro ao último por POSIÇÃO; a data conta outra história.
  await card("antigo no topo", { posicao: 1000, chegou: "2026-02-01", dono: ATENDENTE, valor: 101, tags: ["do-negocio"] });
  await card("meio", { posicao: 2000, chegou: "2026-03-01", valor: 101, tagsDoContato: ["do-contato"] });
  await card("respondeu ontem", { posicao: 3000, chegou: "2026-01-15", valor: 5000, moeda: "EUR" });
  await card("sem valor", { posicao: 4000, chegou: "2026-01-10" });
  await card("acabou de chegar", { posicao: 9000, chegou: "2026-12-21", valor: 101 });
  await card("pessoal", { posicao: 9900, chegou: "2026-12-21", valor: 999, tags: ["so-do-pessoal"], pessoal: true });
  await card("grupo do cliente", { posicao: 9950, chegou: "2026-01-05", stage: ganho });
  await card("fechado", { posicao: 1000, chegou: "2026-05-01", valor: 200, stage: ganho });
  await conversa("respondeu ontem", "2026-12-20", { tags: ["da-conversa"] });
  await conversa("grupo do cliente", "2026-12-22", { grupo: true });
});

afterAll(async () => {
  await pool.end();
});

describe("9062 — os cards que abrem", () => {
  it("⭐ os mais recentes de cada etapa: quem acabou de chegar e quem respondeu, e não os primeiros por posição", async () => {
    const a = await abrir(GERENTE);
    expect(titulos(a)).toEqual(["acabou de chegar", "respondeu ontem"]);
    // O limite é por etapa: a outra traz a dela, com o grupo que falou por último em cima.
    expect(titulos(a, ganho)).toEqual(["grupo do cliente", "fechado"]);
  });

  it("a ordem da etapa inteira: chegada ou última mensagem do cliente, o que for mais novo", async () => {
    expect(titulos(await abrir(GERENTE, 10))).toEqual([
      "acabou de chegar", "respondeu ontem", "meio", "antigo no topo", "sem valor",
    ]);
  });

  it("'ver mais' vale só para a etapa pedida, e o card incluído vem mesmo fora do limite", async () => {
    const mais = await abrir(GERENTE, 1, { [etapa]: 3 });
    expect(titulos(mais)).toHaveLength(3);
    expect(titulos(mais, ganho)).toHaveLength(1);
    expect(titulos(await abrir(GERENTE, 1, {}, [ids["sem valor"]!]))).toEqual(["acabou de chegar", "sem valor"]);
  });

  it("incluir não abre porta: card de contato pessoal continua fora", async () => {
    expect(titulos(await abrir(GERENTE, 1, {}, [ids.pessoal!]))).toEqual(["acabou de chegar"]);
  });

  it("o card vem com as colunas da tabela, como o quadro já lia", async () => {
    const a = await abrir(GERENTE, 1);
    const { rows } = await pool.query(`select to_jsonb(l) as l from crm_leads l where id = $1`, [ids["acabou de chegar"]]);
    const { recente_em, ...semRecente } = a!.cards.find((c) => c.id === ids["acabou de chegar"])!;
    expect(semRecente).toEqual(rows[0]!.l);
    expect(Date.parse(recente_em)).toBe(Date.parse("2026-12-21T00:00:00Z"));
  });
});

describe("9062 — o cabeçalho fala da etapa inteira", () => {
  it("total, última posição, soma por moeda e ponderado arredondado por negócio", async () => {
    const e = (await abrir(GERENTE, 1))!.etapas;
    expect(e[etapa]).toMatchObject({ total: 5, ultima_posicao: 9000 });
    // 101 × 25% = 25,25 → 25 por negócio, três vezes (e não 75,75 → 76).
    expect(e[etapa]!.moedas).toEqual([
      { moeda: "BRL", soma: 303, com_valor: 3, ponderado: 75 },
      { moeda: "EUR", soma: 5000, com_valor: 1, ponderado: 1250 },
    ]);
    expect(e[ganho]!.moedas[0]).toMatchObject({ soma: 200, ponderado: 200 });
  });

  it("os marcadores são os das três caixas, do funil inteiro, sem o que está fora dele", async () => {
    const a = (await abrir(GERENTE, 1))!;
    expect([...a.marcadores].sort()).toEqual(["da-conversa", "do-contato", "do-negocio"]);
    expect(a.tags_do_negocio).toEqual(["do-negocio"]);
  });
});

describe("9062 — quem vê o quê", () => {
  it("⭐ o atendente em 'só os seus' vê, conta e soma só o dele — o mesmo que a RLS", async () => {
    const a = (await abrir(ATENDENTE, 10))!;
    const pelaRls = await como<{ id: string }>(ATENDENTE, `select id from crm_leads where pipeline_id = $1`, [funil]);
    expect(a.cards.map((c) => c.id)).toEqual(pelaRls.map((l) => l.id));
    expect(a.cards.map((c) => c.title)).toEqual(["antigo no topo"]);
    expect(a.etapas[etapa]).toMatchObject({ total: 1, moedas: [{ moeda: "BRL", soma: 101, com_valor: 1 }] });
    expect(a.etapas[ganho]).toBeUndefined();
    expect(a.marcadores).toEqual(["do-negocio"]);
    // Pedir pelo id o card do colega também não o traz.
    expect((await abrir(ATENDENTE, 1, {}, [ids.meio!]))!.cards.map((c) => c.title)).toEqual(["antigo no topo"]);
  });

  it("⭐ de outra organização: NULL, mesmo sendo admin na dela; anônimo nem executa", async () => {
    expect(await abrir(DE_FORA)).toBeNull();
    await expect(como(null, `select public.fn_funil_abertura($1, 15)`, [funil])).rejects.toThrow(/permission denied/);
  });

  it("funil que não existe: NULL, e não erro", async () => {
    const [l] = await como<{ r: null }>(GERENTE, `select public.fn_funil_abertura($1, 15) as r`, [ORG]);
    expect(l!.r).toBeNull();
  });
});
