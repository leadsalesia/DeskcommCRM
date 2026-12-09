import { describe, expect, it } from "vitest";
import type pg from "pg";

import { triggerConfigSchema } from "@/lib/followup/api-schemas";
import { fluxoEnviaModeloEmEtapaSoHumano } from "@/lib/agent-engine/agent/followup-turn";

/**
 * PC-070 — o modelo aprovado de um fluxo MANUAL marcado sai em etapa
 * "só atendimento humano". Aqui: o contrato do gatilho e a leitura da opção.
 * O desvio no envio (sendFixedOutbound) só acontece quando esta leitura diz `true`
 * E o passo é modelo aprovado — texto livre e IA continuam barrados.
 */
function poolQueResponde(rows: unknown[] | Error): pg.Pool {
  return {
    query: async () => {
      if (rows instanceof Error) throw rows;
      return { rows };
    },
  } as unknown as pg.Pool;
}

describe("PC-070 · gatilho manual aceita a opção, os outros não", () => {
  it("manual com a opção é válido", () => {
    expect(triggerConfigSchema.safeParse({ kind: "manual", envia_modelo_em_etapa_so_humano: true }).success).toBe(true);
  });
  it("manual sem a opção segue válido (comportamento de antes)", () => {
    expect(triggerConfigSchema.safeParse({ kind: "manual", cancel_on_reply: false }).success).toBe(true);
  });
  it("gatilho de etapa não aceita a opção", () => {
    expect(
      triggerConfigSchema.safeParse({
        kind: "stage_change",
        params: { stage_id: "724a32b2-bf8f-4217-b529-43c4df66643e" },
        envia_modelo_em_etapa_so_humano: true,
      }).success,
    ).toBe(false);
  });
});

describe("PC-070 · leitura da opção pela inscrição", () => {
  it("true só quando o banco diz true", async () => {
    expect(await fluxoEnviaModeloEmEtapaSoHumano(poolQueResponde([{ liberado: true }]), "o", "e")).toBe(true);
  });
  it("false quando o fluxo não tem a opção, não é manual ou a inscrição não existe", async () => {
    expect(await fluxoEnviaModeloEmEtapaSoHumano(poolQueResponde([{ liberado: false }]), "o", "e")).toBe(false);
    expect(await fluxoEnviaModeloEmEtapaSoHumano(poolQueResponde([{ liberado: null }]), "o", "e")).toBe(false);
    expect(await fluxoEnviaModeloEmEtapaSoHumano(poolQueResponde([]), "o", "e")).toBe(false);
  });
  it("falha de leitura vira false (erra para o lado do humano)", async () => {
    expect(await fluxoEnviaModeloEmEtapaSoHumano(poolQueResponde(new Error("boom")), "o", "e")).toBe(false);
  });
});
