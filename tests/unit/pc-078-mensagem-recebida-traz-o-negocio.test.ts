/**
 * PC-078 — REGRA DE "MENSAGEM RECEBIDA" ENXERGA O NEGÓCIO DE QUEM ESCREVEU.
 *
 * Até aqui o contexto de um evento de mensagem só trazia o contato, e regra com
 * condição `lead.*` (ex.: "respondeu com o card na etapa X → mover para Y")
 * nunca casava, sem erro nem aviso. Medido na Bórbora em 12/12: 4 mensagens
 * recebidas, 0 execuções da regra; a outra regra do mesmo tipo não rodava
 * desde novembro.
 */
import { describe, expect, it } from "vitest";

import { evaluateConditions } from "@/lib/automation/conditions";
import { buildContext } from "@/lib/automation/engine";

type Linha = Record<string, unknown>;
const ORG = "org-1";
const OUTRA_ORG = "org-2";
const ETAPA = "8d4b9a4b-745f-4030-9e7c-1cf419a56a3d";

function banco(tabelas: Record<string, Linha[]>) {
  const consulta = (nome: string) => {
    const iguais: Array<[string, unknown]> = [];
    const casa = () => (tabelas[nome] ?? []).filter((l) => iguais.every(([k, v]) => l[k] === v));
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => {
        iguais.push([k, v]);
        return q;
      },
      maybeSingle: async () => ({ data: casa()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve(ok({ data: casa(), error: null })),
    };
    return q;
  };
  return { from: (n: string) => consulta(n) } as never;
}

const negocio = (p: Partial<Linha>): Linha => ({
  id: "lead-1",
  organization_id: ORG,
  contact_id: "contato-1",
  pipeline_id: "funil-lista",
  stage_id: ETAPA,
  status: "open",
  last_activity_at: "2026-12-12T14:00:00Z",
  created_at: "2026-12-11T10:00:00Z",
  ...p,
});

const evento = {
  id: "ev-1",
  organization_id: ORG,
  event_type: "message.received",
  entity_kind: "message",
  entity_id: "msg-1",
  payload: { contact_id: "contato-1" },
} as never;

const regra = [{ op: "eq", field: "lead.stage_id", value: ETAPA }] as never;

describe("PC-078 · contexto de mensagem recebida", () => {
  it("traz o negócio aberto do contato e a condição de etapa casa", async () => {
    const admin = banco({
      contacts: [{ id: "contato-1", organization_id: ORG }],
      crm_leads: [negocio({})],
      crm_pipelines: [{ id: "funil-vendas", organization_id: ORG, is_default: true }],
    });
    const ctx = await buildContext(admin, evento);
    expect((ctx.lead as Linha | undefined)?.id).toBe("lead-1");
    expect(evaluateConditions(regra, ctx)).toBe(true);
  });

  it("negócio fechado não entra; a condição não casa (como antes)", async () => {
    const admin = banco({
      contacts: [{ id: "contato-1", organization_id: ORG }],
      crm_leads: [negocio({ status: "won" })],
      crm_pipelines: [],
    });
    const ctx = await buildContext(admin, evento);
    expect(ctx.lead).toBeUndefined();
    expect(evaluateConditions(regra, ctx)).toBe(false);
  });

  it("negócio de OUTRA organização nunca entra no contexto", async () => {
    const admin = banco({
      contacts: [{ id: "contato-1", organization_id: ORG }],
      crm_leads: [negocio({ organization_id: OUTRA_ORG })],
      crm_pipelines: [],
    });
    const ctx = await buildContext(admin, evento);
    expect(ctx.lead).toBeUndefined();
  });

  it("dois negócios abertos empatados: não adivinha", async () => {
    const admin = banco({
      contacts: [{ id: "contato-1", organization_id: ORG }],
      crm_leads: [negocio({ id: "a", pipeline_id: "f1" }), negocio({ id: "b", pipeline_id: "f2" })],
      crm_pipelines: [],
    });
    const ctx = await buildContext(admin, evento);
    expect(ctx.lead).toBeUndefined();
  });

  it("com dois abertos, prefere o do funil padrão", async () => {
    const admin = banco({
      contacts: [{ id: "contato-1", organization_id: ORG }],
      crm_leads: [negocio({ id: "a", pipeline_id: "f1" }), negocio({ id: "b", pipeline_id: "padrao" })],
      crm_pipelines: [{ id: "padrao", organization_id: ORG, is_default: true }],
    });
    const ctx = await buildContext(admin, evento);
    expect((ctx.lead as Linha | undefined)?.id).toBe("b");
  });
});
