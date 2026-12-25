import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { iniciarCompraDeCredito, lerExtratoDeCredito, lerTokensDoCiclo } from "@/lib/cobranca/credito-ia";
import { empresaVeIaSoEmTokens, usoSemDinheiro } from "@/lib/cobranca/so-tokens";
import type { UsagePayload } from "@/lib/ai/usage/aggregate";

/**
 * Migration 9054 — plano com franquia em TOKENS: o extrato sai em tokens do
 * ciclo pago, só os pacotes em tokens são oferecidos, e a compra grava os
 * tokens do pacote no crédito.
 */
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const ASSINATURA = { plano_id: "p-tokens", estado: "ativa", provedor: "asaas", provedor_cliente_id: "cus_1" };
const PACOTE_TOKENS = { id: "pk-t", nome: "Recarga", preco_cents: 39000, ia_usd_cents: null, tokens: 100_000_000, arquivado_em: null };
const PACOTE_DO_PLANO = { ...PACOTE_TOKENS, id: "pk-p", nome: "Recarga do plano", tokens: 40_000_000, plano_id: "p-tokens" };
const PACOTE_DE_OUTRO = { ...PACOTE_TOKENS, id: "pk-o", nome: "Recarga alheia", plano_id: "p-outro" };
const PACOTE_DOLAR = { id: "pk-d", nome: "R$ 100", preco_cents: 10000, ia_usd_cents: 1500, tokens: null, arquivado_em: null };

function adminFalso(rpcs: Record<string, unknown>, pacotes: unknown[] = [PACOTE_DOLAR, PACOTE_TOKENS]) {
  const inserts: Array<Record<string, unknown>> = [];
  function consulta(tabela: string) {
    let inserido: Record<string, unknown> | null = null;
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "not", "is", "gte", "order", "limit", "update"]) q[m] = () => q;
    q.insert = (v: Record<string, unknown>) => {
      inserido = v;
      inserts.push(v);
      return q;
    };
    const unico = () => {
      if (tabela === "cobranca_assinaturas") return { data: ASSINATURA, error: null };
      if (tabela === "cobranca_planos") return { data: { teto_ia_usd_cents: null, franquia_tokens: 250_000_000, oferece_credito_ia: true }, error: null };
      if (tabela === "ia_creditos" && inserido) return { data: { id: "c-novo" }, error: null };
      return { data: null, error: null };
    };
    q.maybeSingle = async () => unico();
    q.single = async () => unico();
    q.then = (ok: (v: unknown) => unknown) => {
      if (tabela === "cobranca_pacotes_credito_ia") return Promise.resolve({ data: pacotes, error: null }).then(ok);
      if (tabela === "ia_creditos" && !inserido) return Promise.resolve({ data: [], error: null }).then(ok);
      return Promise.resolve(unico()).then(ok);
    };
    return q;
  }
  const admin = {
    from: (t: string) => consulta(t),
    rpc: async (nome: string) => ({ data: rpcs[nome] ?? null, error: null }),
  } as unknown as SupabaseClient;
  return { admin, inserts };
}

describe("crédito de IA em tokens (migration 9054)", () => {
  it("⭐ o extrato sai em tokens do ciclo e só oferece o pacote em tokens", async () => {
    const { admin } = adminFalso({
      fn_tokens_de_ia_do_ciclo: 135_788_444,
      fn_credito_em_tokens_disponivel: 0,
      fn_inicio_do_ciclo_de_ia: "2026-12-04T03:00:00+00:00",
    });
    const extrato = await lerExtratoDeCredito(admin, ORG);
    expect(extrato.motivoSemOferta).toBeNull();
    expect(extrato.pacotes).toEqual([{ id: "pk-t", nome: "Recarga", preco_cents: 39000, tokens: 100_000_000 }]);
    expect(extrato.tokens).toEqual({
      franquia: 250_000_000,
      usados: 135_788_444,
      credito: 0,
      restantes: 114_211_556,
      excedente: 0,
      para_no_limite: true,
      ciclo_desde: "2026-12-04T03:00:00+00:00",
    });
    expect(extrato.mes?.uso_do_plano_pct).toBe(54);
  });

  it("restantes nunca fica negativo, e o crédito em tokens soma à franquia", async () => {
    const { admin } = adminFalso({
      fn_tokens_de_ia_do_ciclo: 300_000_000,
      fn_credito_em_tokens_disponivel: 100_000_000,
      fn_inicio_do_ciclo_de_ia: "2026-12-04T03:00:00+00:00",
    });
    expect((await lerExtratoDeCredito(admin, ORG)).tokens?.restantes).toBe(50_000_000);
    const { admin: estourado } = adminFalso({ fn_tokens_de_ia_do_ciclo: 400_000_000, fn_credito_em_tokens_disponivel: 0 });
    expect((await lerExtratoDeCredito(estourado, ORG)).tokens?.restantes).toBe(0);
  });

  it("⭐ 9067: plano que não para no limite mostra o que passou da franquia e do crédito", async () => {
    const { admin } = adminFalso({
      fn_tokens_de_ia_do_ciclo: 400_000_000,
      fn_credito_em_tokens_disponivel: 100_000_000,
      fn_ia_para_no_limite: false,
    });
    expect((await lerExtratoDeCredito(admin, ORG)).tokens).toMatchObject({ restantes: 0, excedente: 50_000_000, para_no_limite: false });
  });

  it("⭐ 9067: plano com pacote próprio vê só os dele; sem pacote próprio, só os sem dono", async () => {
    const nomes = async (pacotes: unknown[]) => (await lerExtratoDeCredito(adminFalso({}, pacotes).admin, ORG)).pacotes.map((p) => p.id);
    expect(await nomes([PACOTE_TOKENS, PACOTE_DO_PLANO, PACOTE_DE_OUTRO, PACOTE_DOLAR])).toEqual(["pk-p"]);
    expect(await nomes([PACOTE_TOKENS, PACOTE_DE_OUTRO])).toEqual(["pk-t"]);
    expect(await nomes([PACOTE_DE_OUTRO])).toEqual([]);
    // Arquivar o pacote próprio tira a venda: não abre para o plano o preço dos outros.
    expect(await nomes([PACOTE_TOKENS, { ...PACOTE_DO_PLANO, arquivado_em: "2027-01-01T00:00:00Z" }])).toEqual([]);
  });

  it("9067: o pacote de outro plano não é comprável pelo id", async () => {
    const { admin } = adminFalso({}, [PACOTE_TOKENS, PACOTE_DE_OUTRO]);
    const r = await iniciarCompraDeCredito(admin, { orgId: ORG, pacoteId: "pk-o", actorUserId: "u1", requestId: "r1" });
    expect(r).toMatchObject({ ok: false, code: "pacote_inexistente" });
  });

  it("a compra grava no crédito os tokens do pacote", async () => {
    const { admin, inserts } = adminFalso({});
    const iniciar = vi.fn(async () => ({ pagamentoRef: "pay_1", url: "https://www.asaas.com/i/1" }));
    const r = await iniciarCompraDeCredito(admin, {
      orgId: ORG,
      pacoteId: "pk-t",
      actorUserId: "u1",
      requestId: "r1",
      adaptadorDe: () => ({ iniciarCompraDeCredito: iniciar }) as never,
    });
    expect(r.ok).toBe(true);
    expect(inserts[0]).toMatchObject({ tokens: 100_000_000, ia_usd_cents: null, preco_cents: 39000 });
  });

  it("o pacote em dólar não é comprável num plano em tokens", async () => {
    const { admin } = adminFalso({});
    const r = await iniciarCompraDeCredito(admin, { orgId: ORG, pacoteId: "pk-d", actorUserId: "u1", requestId: "r1" });
    expect(r).toMatchObject({ ok: false, code: "pacote_inexistente" });
  });
});

describe("usoSemDinheiro", () => {
  it("⭐ tira todo valor em dinheiro do payload de Uso de IA e mantém os tokens", () => {
    const payload = {
      range: { from: "2026-12-01", to: "2026-12-16" },
      totals: {
        cost_cents: 4786,
        total_tokens: 135_788_444,
        invocations: 10,
        input_tokens: 130_000_000,
        cache_read_tokens: 120_000_000,
        cache_hit_rate: 0.92,
        agent_turns: 5,
        avg_cost_per_turn_cents: 12.5,
        p50_latency_ms: 100,
        p95_latency_ms: 200,
        handoff_rate: 0.1,
      },
      series: {
        cost_cents: [{ day: "2026-12-16", value: 300 }],
        total_tokens: [{ day: "2026-12-16", value: 9_000_000 }],
        p50_latency_ms: [],
        p95_latency_ms: [],
        handoff_rate: [],
      },
      by_kind: { agent_turn: 10 },
    } satisfies UsagePayload;
    const limpo = usoSemDinheiro(payload);
    expect(limpo.totals.cost_cents).toBe(0);
    expect(limpo.totals.avg_cost_per_turn_cents).toBeNull();
    expect(limpo.series.cost_cents).toEqual([]);
    expect(limpo.totals.total_tokens).toBe(135_788_444);
    expect(limpo.series.total_tokens).toEqual(payload.series.total_tokens);
  });

  it("⭐ Uso de IA: a conta de tokens do ciclo é a mesma de Plano e cobrança", async () => {
    const { admin } = adminFalso({
      fn_franquia_de_tokens_do_plano: 228_000_000,
      fn_tokens_de_ia_do_ciclo: 160_882_411,
      fn_credito_em_tokens_disponivel: 0,
      fn_inicio_do_ciclo_de_ia: "2026-12-04T03:00:00+00:00",
    });
    expect(await lerTokensDoCiclo(admin, ORG)).toEqual({
      franquia: 228_000_000,
      usados: 160_882_411,
      credito: 0,
      restantes: 67_117_589,
      excedente: 0,
      para_no_limite: true,
      ciclo_desde: "2026-12-04T03:00:00+00:00",
    });
    const { admin: emDolar } = adminFalso({ fn_franquia_de_tokens_do_plano: null });
    expect(await lerTokensDoCiclo(emDolar, ORG)).toBeNull();
  });

  it("⭐ dentro da organização em tokens ninguém vê dinheiro (o admin da plataforma inclusive)", async () => {
    // A regra não tem mais o parâmetro do admin da plataforma: só o plano decide (16/12/2026).
    expect(empresaVeIaSoEmTokens.length).toBe(2);
    expect(await empresaVeIaSoEmTokens(adminFalso({ fn_franquia_de_tokens_do_plano: 228_000_000 }).admin, ORG)).toBe(true);
    expect(await empresaVeIaSoEmTokens(adminFalso({ fn_franquia_de_tokens_do_plano: null }).admin, ORG)).toBe(false);
    // Banco engasgou: falha fechado, escondendo o dinheiro.
    const comErro = { rpc: async () => ({ data: null, error: { code: "XX000" } }) } as unknown as SupabaseClient;
    expect(await empresaVeIaSoEmTokens(comErro, ORG)).toBe(true);
  });
});
