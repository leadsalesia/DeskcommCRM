/**
 * PC-107 — o que o servidor mede antes de mostrar a prévia: quem entraria de uma vez
 * numa automação de tempo, o ritmo do grupo, e o que faz o assistente parar sozinho.
 */
import { describe, expect, it } from "vitest";

import type { SupabaseClient } from "@supabase/supabase-js";

import { lerConfig } from "@/lib/channels/agenda-dos-grupos/regras";
import type { AcaoPronta } from "@/lib/assistente/acoes";
import type { ContextoDoEscritorio } from "@/lib/assistente/contexto";
import { medir, soltarPresos, usoDoCiclo } from "@/lib/assistente/servidor";

const ORG = "org";
const AGORA = new Date("2027-01-20T13:00:00Z");
const t = (s: string) => s;
type Linha = Record<string, unknown>;

/** O mínimo do PostgREST que estas leituras usam, com os filtros aplicados de verdade. */
function banco(tabelas: Record<string, Linha[]>, rpc: Record<string, unknown> = {}) {
  const from = (tabela: string) => {
    let linhas = [...(tabelas[tabela] ?? [])];
    let patch: Linha | null = null;
    let teto = Infinity;
    const ler = (l: Linha, c: string) => (c.startsWith("payload->>") ? (l.payload as Linha)[c.slice(10)] : l[c]);
    const f = (teste: (l: Linha) => boolean) => ((linhas = linhas.filter(teste)), q);
    const q: Record<string, unknown> = {
      select: () => q,
      update: (p: Linha) => ((patch = p), q),
      eq: (c: string, v: unknown) => f((l) => ler(l, c) === v),
      neq: (c: string, v: unknown) => f((l) => ler(l, c) !== v),
      in: (c: string, vs: unknown[]) => f((l) => vs.includes(ler(l, c))),
      not: (c: string, _o: string, v: unknown) => f((l) => (ler(l, c) ?? null) !== v),
      gt: (c: string, v: string) => f((l) => String(ler(l, c)) > v),
      gte: (c: string, v: string) => f((l) => String(ler(l, c)) >= v),
      lt: (c: string, v: string) => f((l) => String(ler(l, c)) < v),
      lte: (c: string, v: string) => f((l) => String(ler(l, c)) <= v),
      order: (c: string) => (linhas.sort((a, b) => (String(a[c]) < String(b[c]) ? -1 : 1)), q),
      limit: (n: number) => ((teto = n), q),
      then: (ok: (r: unknown) => void) => {
        linhas = linhas.slice(0, teto);
        if (patch) for (const l of linhas) Object.assign(l, patch);
        ok({ data: linhas, count: linhas.length, error: null });
      },
    };
    return q;
  };
  return { from, rpc: async (nome: string) => ({ data: rpc[nome], error: null }) } as unknown as SupabaseClient;
}

const contexto = { fuso: "America/Sao_Paulo", agenda_dos_grupos: lerConfig({ ligada: true, ritmo_unidade: "dia", ritmo_maximo: 1, janela_inicio: 8, janela_fim: 20, dias: [1, 2, 3, 4, 5, 6] }) } as ContextoDoEscritorio;
const automacao = (trigger_event: string, trigger_config: object, acao: string, conditions: object[] = []) =>
  ({ tipo: "criar_automacao", corpo: { name: "x", trigger_event, trigger_config, conditions, actions: [{ type: acao, config: {} }] }, rotulos: { quando: "", vale_para: null, faz: [] } }) as unknown as AcaoPronta;
const leads = (n: number, extra: Linha = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(4, "0"), organization_id: ORG, status: "open", contact_id: `c${i}`, pipeline_id: "f", stage_id: "e", created_at: "2026-12-01T00:00:00Z", stage_changed_at: "2026-12-01T00:00:00Z", ...extra }));
const silencio = { dias: 7, direcao: "do_cliente", pipeline_id: "f", proteger_pela_agenda: true };
const parado = { dias: 7, pipeline_id: "f", stage_id: "e", proteger_pela_agenda: true };

describe("quem entra de uma vez", () => {
  it("⭐ conta quem já está em silêncio, pela última mensagem, em todas as páginas", async () => {
    // 230 cards: passa de uma página. Os 5 primeiros escreveram ontem.
    const conversations = Array.from({ length: 230 }, (_, i) => ({ organization_id: ORG, contact_id: `c${i}`, last_inbound_at: i < 5 ? "2027-01-19T10:00:00Z" : "2026-12-20T10:00:00Z" }));
    const db = banco({ crm_leads: [...leads(230), ...leads(3, { id: "zz", organization_id: "outra" })], conversations });
    const r = await medir(db, ORG, automacao("lead.silent_for", silencio, "create_task"), contexto, AGORA, t);
    expect(r).toMatchObject({ medido: { de_uma_vez: { n: 225, ou_mais: false } }, recusa: null });
  });

  it("⭐ mensagem no WhatsApp para mais de 50 pessoas de uma vez não vira prévia; até 50, vira com o número", async () => {
    const acao = automacao("lead.stage_stale", parado, "send_whatsapp_message");
    const muitos = await medir(banco({ crm_leads: leads(51) }), ORG, acao, contexto, AGORA, t);
    expect(muitos.recusa).toContain("51 pessoas de uma vez");
    const poucos = await medir(banco({ crm_leads: leads(50) }), ORG, acao, contexto, AGORA, t);
    expect(poucos).toMatchObject({ recusa: null, medido: { de_uma_vez: { n: 50 } } });
    // O mesmo limite vale para LIGAR uma que já existe; desligar nunca é barrado.
    const existente = (ligar: boolean) =>
      ({ tipo: "ligar_automacao", ligar, regra: { trigger_event: "lead.stage_stale", trigger_config: parado }, descricao: { linhas: [], mensagens: [], fala_com_cliente: true } }) as unknown as AcaoPronta;
    expect((await medir(banco({ crm_leads: leads(51) }), ORG, existente(true), contexto, AGORA, t)).recusa).toContain("51 pessoas");
    expect((await medir(banco({ crm_leads: leads(51) }), ORG, existente(false), contexto, AGORA, t)).recusa).toBeNull();
  });
});

it("⭐ quantas vezes em 7 dias: o mesmo fato gravado duas vezes conta uma", async () => {
  const ev = (entity_kind: string, to_stage_id: string, created_at = "2027-01-18T00:00:00Z") => ({ organization_id: ORG, event_type: "lead.stage_changed", entity_kind, created_at, payload: { to_stage_id } });
  const event_log = [ev("lead", "e2"), ev("crm_lead", "e2"), ev("crm_lead", "e1"), ev("crm_lead", "e2", "2027-01-01T00:00:00Z")];
  const acao = automacao("lead.stage_changed", {}, "add_tag", [{ field: "event.to_stage_id", op: "eq", value: "e2" }]);
  expect((await medir(banco({ event_log }), ORG, acao, contexto, AGORA, t)).medido.vezes).toBe(1);
});

it("⭐ postagem que passa do ritmo é dita antes da prévia, com a hora da empresa", async () => {
  const agenda_grupos_postagens = [{ organization_id: ORG, group_chat_id: "g", status: "agendada", enviar_em: "2027-01-21T12:00:00.000Z" }];
  const acao = { tipo: "postar_no_grupo", corpo: { grupos: ["g"], enviar_em: "2027-01-21T14:30:00.000Z" } } as unknown as AcaoPronta;
  const r = await medir(banco({ agenda_grupos_postagens }), ORG, acao, contexto, AGORA, t);
  expect(r.recusa).toBe("Passa do ritmo da empresa (até 1 por dia em cada grupo) em 21/01 às 11h30. Escolha outro dia ou horário e eu preparo de novo.");
});

it("⭐ o assistente para sozinho: dúvidas no limite do mês, ou limite em dinheiro que para a IA", async () => {
  const uso = (l: Linha) => usoDoCiclo(banco({}, { fn_fatia_do_assistente: [{ limite: "7000000", usados: "0", duvidas: "0", teto_em_dinheiro: false, ...l }] }), ORG);
  expect(await uso({})).toEqual({ pedidos_do_mes: 116, pedidos_usados: 0, acabou: false, parado: null });
  expect((await uso({ usados: "7000000" }))).toMatchObject({ acabou: true, parado: null });
  expect((await uso({ duvidas: "6999999" })).parado).toBeNull();
  expect((await uso({ duvidas: "7000000" })).parado).toBe("duvidas");
  // Fatia zero no plano: a dúvida ainda tem o mínimo.
  expect((await uso({ limite: "0", duvidas: "4999999" })).parado).toBeNull();
  expect((await uso({ limite: null, teto_em_dinheiro: true })).parado).toBe("teto_em_dinheiro");
});

it("⭐ pedido preso no meio volta para a pessoa com a verdade; o recente e o de outro não são tocados", async () => {
  const p = (extra: Linha) => ({ organization_id: ORG, user_id: "u", status: "executando", confirmado_em: "2027-01-20T12:50:00Z", ...extra });
  const linhas = [p({}), p({ confirmado_em: "2027-01-20T12:58:00Z" }), p({ user_id: "outro" }), p({ status: "desfazendo", desfeito_em: "2027-01-20T12:50:00Z" })];
  await soltarPresos(banco({ assistente_pedidos: linhas }), ORG, "u", AGORA, t);
  expect(linhas.map((l) => l.status)).toEqual(["falhou", "executando", "executando", "feito"]);
  expect((linhas[0] as Linha).erro).toContain("Confira na tela");
});
