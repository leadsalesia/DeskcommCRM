/**
 * PC-068 — "cliente que volta não abre card novo": a regra, caso a caso.
 *
 * Roda a FUNÇÃO REAL (`avaliarQuemVolta`, e `garantirLeadDaConversa` com ela)
 * contra um banco de mentira que responde pelos FILTROS de cada consulta, não
 * pela ordem das chamadas.
 *
 * O que se congela:
 *   - chave desligada (padrão) = nada muda, o card nasce como antes;
 *   - ligada: card fechado mais recente GANHO → não nasce;
 *   - PERDIDO por motivo fora da lista → não nasce; por motivo DA lista (quem
 *     só sumiu) → nasce, como antes;
 *   - atendido pelo número que não abre card, com a equipe tendo escrito → não
 *     nasce; conversa lá sem mensagem da equipe → nasce;
 *   - toda leitura que falha cai no card de antes, nunca no silêncio.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const campanha = vi.fn(async () => null as unknown);
vi.mock("@/lib/campanhas/origem-do-lead", () => ({
  origemDeCampanhaDaConversa: () => campanha(),
  marcaDaOrigem: () => ({}),
}));
vi.mock("@/lib/contacts/cliente-pela-agenda", () => ({ lerClientePelaAgenda: async () => false }));
vi.mock("@/lib/leads/activity-emitter", () => ({ emitLeadActivity: async () => ({ ok: true }) }));

import { avaliarQuemVolta } from "@/lib/leads/cliente-que-volta";
import { configClienteQueVolta } from "@/lib/leads/cliente-que-volta-config";
import { garantirLeadDaConversa } from "@/lib/leads/nascimento-do-lead";

const ORG = "org-1";
const OUTRA_ORG = "org-2";
const CONTATO = "contato-1";

type Linha = Record<string, unknown>;

interface Banco {
  settings: Record<string, unknown>;
  leads: Linha[];
  numeros: Linha[];
  conversas: Linha[];
  mensagens: Linha[];
  falhaEm?: string;
  nascimentos: number;
}

function banco(parcial: Partial<Banco> = {}): Banco {
  return {
    settings: { cliente_que_volta: { ligado: true, motivos_que_voltam_a_entrada: ["Não respondeu há 72 horas"] } },
    leads: [],
    numeros: [
      { id: "num-anuncios", organization_id: ORG, abre_card: true, funil_de_entrada_id: null, etapa_de_entrada_id: null },
      { id: "num-interno", organization_id: ORG, abre_card: false, funil_de_entrada_id: null, etapa_de_entrada_id: null },
    ],
    conversas: [],
    mensagens: [],
    nascimentos: 0,
    ...parcial,
  };
}

/** Responde pelos FILTROS de cada consulta, como o PostgREST. */
function makeDb(b: Banco) {
  const tabelas: Record<string, () => Linha[]> = {
    organizations: () => [{ id: ORG, settings: b.settings }],
    crm_leads: () => b.leads,
    channel_sessions: () => b.numeros,
    conversations: () => b.conversas,
    messages: () => b.mensagens,
    contacts: () => [
      {
        id: CONTATO,
        organization_id: ORG,
        is_blocked: false,
        is_personal: false,
        display_name: "Pessoa",
        name: null,
        phone_number: null,
        source: null,
        source_metadata: null,
        first_service_at: null,
      },
    ],
    crm_pipelines: () => [{ id: "funil-padrao", organization_id: ORG, is_default: true, is_archived: false }],
    crm_stages: () => [
      { id: "etapa-1", organization_id: ORG, pipeline_id: "funil-padrao", position: 1, is_won: false, is_lost: false, is_archived: false },
    ],
  };
  return {
    from(nome: string) {
      const eq: Record<string, unknown> = {};
      const inn: Record<string, unknown[]> = {};
      const ordens: Array<{ col: string; asc: boolean }> = [];
      let limite: number | null = null;
      const linhas = () => {
        if (b.falhaEm === nome) return { erro: { message: `falhou ${nome}` } };
        let r = (tabelas[nome]?.() ?? []).filter(
          (l) =>
            Object.entries(eq).every(([k, v]) => l[k] === v) &&
            Object.entries(inn).every(([k, vs]) => vs.includes(l[k])),
        );
        for (const o of [...ordens].reverse()) {
          r = [...r].sort((x, y) => {
            const a = String(x[o.col] ?? "");
            const c = String(y[o.col] ?? "");
            return o.asc ? a.localeCompare(c) : c.localeCompare(a);
          });
        }
        if (limite !== null) r = r.slice(0, limite);
        return { linhas: r };
      };
      const q = {
        select: () => q,
        eq: (k: string, v: unknown) => ((eq[k] = v), q),
        in: (k: string, vs: unknown[]) => ((inn[k] = vs), q),
        is: () => q,
        neq: () => q,
        order: (col: string, o?: { ascending?: boolean }) => (ordens.push({ col, asc: o?.ascending !== false }), q),
        limit: (n: number) => ((limite = n), q),
        maybeSingle: async () => {
          const r = linhas();
          return "erro" in r ? { data: null, error: r.erro } : { data: r.linhas[0] ?? null, error: null };
        },
        then: (ok: (v: unknown) => unknown) => {
          const r = linhas();
          return Promise.resolve("erro" in r ? { data: null, error: r.erro } : { data: r.linhas, error: null }).then(ok);
        },
      };
      return q;
    },
    rpc: async (nome: string) => {
      if (nome === "fn_nascer_lead_da_conversa") b.nascimentos += 1;
      return { data: "lead-novo", error: null };
    },
  } as never;
}

const cfg = (b: Banco) => configClienteQueVolta(b.settings);

let b: Banco;
beforeEach(() => {
  b = banco();
  campanha.mockImplementation(async () => null);
});

describe("a chave", () => {
  it("ausente, inválida ou ligado != true = desligada", () => {
    expect(configClienteQueVolta(null).ligado).toBe(false);
    expect(configClienteQueVolta({}).ligado).toBe(false);
    expect(configClienteQueVolta({ cliente_que_volta: { ligado: "sim" } }).ligado).toBe(false);
    expect(configClienteQueVolta({ cliente_que_volta: { ligado: true } }).ligado).toBe(false);
  });

  it("desligada, nem card ganho segura o card novo", async () => {
    b.settings = {};
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });
});

describe("card fechado mais recente", () => {
  it("ganho → volta (card_ganho)", async () => {
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: true, razao: "card_ganho", leadId: "l1" });
  });

  it("perdido por motivo fora da lista → volta (card_perdido)", async () => {
    b.leads = [{ id: "l2", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: "Sem interesse", closed_at: "2026-11-25" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toMatchObject({ volta: true, razao: "card_perdido" });
  });

  it("perdido por motivo DA lista (só sumiu) → não volta, maiúsculas e espaços não importam", async () => {
    b.leads = [{ id: "l3", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: "  não respondeu HÁ 72 horas ", closed_at: "2026-11-25" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });

  it("acento e espaço extra não importam", async () => {
    b.leads = [{ id: "l6", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: "Nao  respondeu ha 72 horas", closed_at: "2026-11-25" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });

  it("motivo CANÔNICO gravado como chave casa pelo rótulo da tela e pela chave", async () => {
    b.leads = [{ id: "l7", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: "no_response", closed_at: "2026-11-25" }];
    b.settings = { cliente_que_volta: { ligado: true, motivos_que_voltam_a_entrada: ["Sem resposta do cliente"] } };
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
    b.settings = { cliente_que_volta: { ligado: true, motivos_que_voltam_a_entrada: ["no_response"] } };
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
    b.settings = { cliente_que_volta: { ligado: true, motivos_que_voltam_a_entrada: ["Preço"] } };
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toMatchObject({ volta: true, razao: "card_perdido" });
  });

  it("perdido sem motivo → volta (só a lista libera)", async () => {
    b.leads = [{ id: "l4", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: null, closed_at: "2026-11-25" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toMatchObject({ volta: true, razao: "card_perdido" });
  });

  it("o MAIS RECENTE decide: ganho antigo + perda por sumiço depois → não volta", async () => {
    b.leads = [
      { id: "antigo", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-10-01" },
      { id: "recente", organization_id: ORG, contact_id: CONTATO, status: "lost", lost_reason: "Não respondeu há 72 horas", closed_at: "2026-11-30" },
    ];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });

  it("card de OUTRA organização não conta", async () => {
    b.leads = [{ id: "l5", organization_id: OUTRA_ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });
});

describe("atendido pelo número que não abre card", () => {
  it("conversa lá com mensagem da equipe → volta", async () => {
    b.conversas = [{ id: "c-int", organization_id: ORG, contact_id: CONTATO, channel_session_id: "num-interno" }];
    b.mensagens = [{ id: "m1", organization_id: ORG, conversation_id: "c-int", direction: "outbound", sent_via: "external_device" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({
      volta: true,
      razao: "conversa_no_numero_sem_card",
      leadId: null,
    });
  });

  it("conversa lá só com mensagem do contato → não volta", async () => {
    b.conversas = [{ id: "c-int", organization_id: ORG, contact_id: CONTATO, channel_session_id: "num-interno" }];
    b.mensagens = [{ id: "m1", organization_id: ORG, conversation_id: "c-int", direction: "inbound" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });

  it.each(["ai", "automation", "system"])("mensagem enviada por %s no número interno não conta", async (via) => {
    b.conversas = [{ id: "c-int", organization_id: ORG, contact_id: CONTATO, channel_session_id: "num-interno" }];
    b.mensagens = [{ id: "m1", organization_id: ORG, conversation_id: "c-int", direction: "outbound", sent_via: via }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });

  it("conversa com a equipe no número que ABRE card não conta", async () => {
    b.conversas = [{ id: "c-anu", organization_id: ORG, contact_id: CONTATO, channel_session_id: "num-anuncios" }];
    b.mensagens = [{ id: "m1", organization_id: ORG, conversation_id: "c-anu", direction: "outbound", sent_via: "external_device" }];
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });
});

describe("falha cai no card de antes, nunca no silêncio", () => {
  it.each(["crm_leads", "channel_sessions", "conversations", "messages"])("leitura de %s falhou → não volta", async (tabela) => {
    b.leads = [];
    b.conversas = [{ id: "c-int", organization_id: ORG, contact_id: CONTATO, channel_session_id: "num-interno" }];
    b.mensagens = [{ id: "m1", organization_id: ORG, conversation_id: "c-int", direction: "outbound", sent_via: "external_device" }];
    b.falhaEm = tabela;
    expect(await avaliarQuemVolta(makeDb(b), ORG, CONTATO, cfg(b))).toEqual({ volta: false });
  });
});

describe("no nascimento do lead", () => {
  const dados = { organizationId: ORG, contactId: CONTATO, conversationId: "conv-1", channelSessionId: "num-anuncios" };

  it("ligada + card ganho → card não nasce, motivo cliente_que_volta", async () => {
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toMatchObject({ criado: false, motivo: "cliente_que_volta", detalhe: "card_ganho" });
    expect(b.nascimentos).toBe(0);
  });

  it("desligada + card ganho → card nasce como antes", async () => {
    b.settings = {};
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toMatchObject({ criado: true });
    expect(b.nascimentos).toBe(1);
  });

  it("ligada + leitura da chave falhou → card nasce como antes", async () => {
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    b.falhaEm = "organizations";
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toMatchObject({ criado: true });
  });

  it("campanha que declara funil continua decidindo antes da regra", async () => {
    b.leads = [{ id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" }];
    campanha.mockImplementation(async () => ({ pipelineId: "funil-padrao", stageId: "etapa-1", campanhaId: "c1" }));
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toMatchObject({ criado: true });
  });

  it("contato com card ABERTO e chave ligada → já existe, a regra nem é perguntada", async () => {
    b.leads = [
      { id: "aberto", organization_id: ORG, contact_id: CONTATO, status: "open", lost_reason: null, closed_at: null },
      { id: "l1", organization_id: ORG, contact_id: CONTATO, status: "won", lost_reason: null, closed_at: "2026-11-17" },
    ];
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toEqual({ criado: false, motivo: "ja_existe" });
  });

  it("contato novo, sem história, com a chave ligada → card nasce", async () => {
    const r = await garantirLeadDaConversa(makeDb(b), dados as never);
    expect(r).toMatchObject({ criado: true });
  });
});
