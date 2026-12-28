import { describe, expect, it } from "vitest";

import { AgenteRepublicadoError, StaleServiceBoundaryError } from "@/lib/atendimento/fronteira";

import { assertAgentOperationPg, type AgentOperationContext } from "./operation";

const CONTEXTO: AgentOperationContext = { organizationId: "org", agentId: "agente", versionId: "v1", revision: "17" };
const LIGADO = {
  published_version_id: "v1",
  operation_revision: "17",
  operation_mode: "automatic",
  paused_at: null as string | null,
  archived_at: null as string | null,
};
const confere = async (linha: typeof LIGADO | null) => {
  const db = { query: async () => ({ rows: linha ? [linha] : [] }) } as never;
  return assertAgentOperationPg(db, CONTEXTO).then(
    () => null,
    (e: unknown) => e as Error,
  );
};

describe("PC-112 · o agente mudou no meio do turno", () => {
  it("nada mudou: segue", async () => {
    expect(await confere(LIGADO)).toBeNull();
  });

  it("publicado de novo e ainda ligado: a resposta velha não sai, e o turno se refaz", async () => {
    const erro = await confere({ ...LIGADO, published_version_id: "v2", operation_revision: "18" });
    expect(erro).toBeInstanceOf(AgenteRepublicadoError);
    // Segue sendo descarte para quem está enviando: nenhuma bolha velha escapa.
    expect(erro).toBeInstanceOf(StaleServiceBoundaryError);
  });

  it.each([
    ["pausado", { paused_at: "2026-12-28T21:00:00Z" }],
    ["arquivado", { archived_at: "2026-12-28T21:00:00Z" }],
    ["em modo assistido", { operation_mode: "assisted" }],
  ])("%s junto com a versão nova: descarta de vez", async (_nome, extra) => {
    const erro = await confere({ ...LIGADO, published_version_id: "v2", operation_revision: "18", ...extra });
    expect(erro).toBeInstanceOf(StaleServiceBoundaryError);
    expect(erro).not.toBeInstanceOf(AgenteRepublicadoError);
  });

  it("agente que não existe mais: descarta de vez", async () => {
    expect(await confere(null)).not.toBeInstanceOf(AgenteRepublicadoError);
  });
});
