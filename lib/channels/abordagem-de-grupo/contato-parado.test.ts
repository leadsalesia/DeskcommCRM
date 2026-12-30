import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { chamaContatoParado, contatoParadoPodeSerChamado, podeChamarContato } from "./contato-parado";

describe("chave chamar contato parado (PC-093)", () => {
  it("desligada por padrão e com qualquer forma estranha", () => {
    expect(chamaContatoParado(null)).toBe(false);
    expect(chamaContatoParado({})).toBe(false);
    expect(chamaContatoParado({ abordagem_chama_contato_parado: true })).toBe(false);
    expect(chamaContatoParado({ abordagem_chama_contato_parado: { ligado: "sim" } })).toBe(false);
    expect(chamaContatoParado({ abordagem_chama_contato_parado: { ligado: false } })).toBe(false);
  });
  it("ligada só com ligado: true", () => {
    expect(chamaContatoParado({ abordagem_chama_contato_parado: { ligado: true } })).toBe(true);
  });
});

describe("pode chamar o contato que já existe", () => {
  it("só sem conversa nas últimas horas e sem ser cliente", () => {
    expect(podeChamarContato({ conversouNasUltimasHoras: false, ehCliente: false })).toBe(true);
    expect(podeChamarContato({ conversouNasUltimasHoras: true, ehCliente: false })).toBe(false);
    expect(podeChamarContato({ conversouNasUltimasHoras: false, ehCliente: true })).toBe(false);
    expect(podeChamarContato({ conversouNasUltimasHoras: true, ehCliente: true })).toBe(false);
    expect(podeChamarContato({ conversouNasUltimasHoras: false, ehCliente: false, temCompromisso: true })).toBe(false);
  });
});

type Resposta = { data: unknown; error: unknown };

/** Banco falso: cada tabela devolve a resposta dada, em qualquer cadeia de filtros. */
function bancoFalso(por: Record<string, Resposta | Resposta[]>): SupabaseClient {
  const usadas: Record<string, number> = {};
  const from = (tabela: string) => {
    const lista = por[tabela];
    const i = usadas[tabela] ?? 0;
    usadas[tabela] = i + 1;
    const r: Resposta = Array.isArray(lista) ? (lista[i] ?? lista[lista.length - 1]!) : (lista ?? { data: null, error: null });
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "is", "gte", "limit"]) q[m] = () => q;
    q.maybeSingle = async () => r;
    q.then = (ok: (v: Resposta) => unknown) => Promise.resolve(r).then(ok);
    return q;
  };
  return { from } as unknown as SupabaseClient;
}

const AGORA = new Date("2026-12-21T12:00:00Z");
const contato = { data: { phone_number: null }, error: null };
const semNada = { data: [], error: null };

describe("contatoParadoPodeSerChamado (banco falso)", () => {
  it("contato limpo: chama", async () => {
    const db = bancoFalso({ contacts: contato, messages: semNada, crm_leads: semNada });
    expect(await contatoParadoPodeSerChamado(db, "org", "c1", AGORA)).toBe(true);
  });
  it("mensagem nas últimas 24h: não chama", async () => {
    const db = bancoFalso({ contacts: contato, messages: { data: [{ id: "m" }], error: null }, crm_leads: semNada });
    expect(await contatoParadoPodeSerChamado(db, "org", "c1", AGORA)).toBe(false);
  });
  it("card ganho: não chama", async () => {
    const db = bancoFalso({ contacts: contato, messages: semNada, crm_leads: { data: [{ status: "won", crm_pipelines: null }], error: null } });
    expect(await contatoParadoPodeSerChamado(db, "org", "c1", AGORA)).toBe(false);
  });
  it("card no funil de clientes: não chama", async () => {
    const db = bancoFalso({
      contacts: contato,
      messages: semNada,
      crm_leads: { data: [{ status: "open", crm_pipelines: { is_client_pipeline: true } }], error: null },
    });
    expect(await contatoParadoPodeSerChamado(db, "org", "c1", AGORA)).toBe(false);
  });
  it("⭐ compromisso marcado para a frente só pesa para quem pede; agenda ilegível, na dúvida, não chama", async () => {
    const com = (r: Resposta) => bancoFalso({ contacts: contato, messages: semNada, crm_leads: semNada, calendar_appointments: r });
    const marcado = { data: [{ id: "a" }], error: null };
    expect(await contatoParadoPodeSerChamado(com(marcado), "org", "c1", AGORA)).toBe(true);
    expect(await contatoParadoPodeSerChamado(com(marcado), "org", "c1", AGORA, { semCompromisso: true })).toBe(false);
    expect(await contatoParadoPodeSerChamado(com(semNada), "org", "c1", AGORA, { semCompromisso: true })).toBe(true);
    expect(await contatoParadoPodeSerChamado(com({ data: null, error: { message: "x" } }), "org", "c1", AGORA, { semCompromisso: true })).toBe(false);
  });
  it("card perdido em funil comum: chama", async () => {
    const db = bancoFalso({
      contacts: contato,
      messages: semNada,
      crm_leads: { data: [{ status: "lost", crm_pipelines: [{ is_client_pipeline: false }] }], error: null },
    });
    expect(await contatoParadoPodeSerChamado(db, "org", "c1", AGORA)).toBe(true);
  });
  it("erro em qualquer leitura (gêmeos, mensagens, cards): não chama", async () => {
    const erro = { data: null, error: { message: "x" } };
    const comTel = { data: { phone_number: "+5531999998888" }, error: null };
    expect(await contatoParadoPodeSerChamado(bancoFalso({ contacts: [comTel, erro], messages: semNada, crm_leads: semNada }), "o", "c", AGORA)).toBe(false);
    expect(await contatoParadoPodeSerChamado(bancoFalso({ contacts: erro, messages: semNada, crm_leads: semNada }), "o", "c", AGORA)).toBe(false);
    expect(await contatoParadoPodeSerChamado(bancoFalso({ contacts: contato, messages: erro, crm_leads: semNada }), "o", "c", AGORA)).toBe(false);
    expect(await contatoParadoPodeSerChamado(bancoFalso({ contacts: contato, messages: semNada, crm_leads: erro }), "o", "c", AGORA)).toBe(false);
  });
});
