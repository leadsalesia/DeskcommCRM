import { describe, expect, it, vi } from "vitest";

import { configGruposNoFunil } from "./card-no-funil";
import { gravarMensagemDeGrupo, type EntradaDeGrupo, type IngestDeGrupoDb } from "./ingest";

const ORG = "11111111-1111-4111-8111-111111111111";

describe("configGruposNoFunil", () => {
  it("desligada por padrão e com qualquer forma estranha", () => {
    expect(configGruposNoFunil(null).ligado).toBe(false);
    expect(configGruposNoFunil({}).ligado).toBe(false);
    expect(configGruposNoFunil({ grupos_no_funil: "sim" }).ligado).toBe(false);
    expect(configGruposNoFunil({ grupos_no_funil: { ligado: "true" } }).ligado).toBe(false);
  });
  it("ligada com funil escolhido", () => {
    const p = "33333333-3333-4333-8333-333333333333";
    expect(configGruposNoFunil({ grupos_no_funil: { ligado: true, pipeline_id: p } })).toEqual({ ligado: true, pipelineId: p });
  });
});

describe("card do grupo na entrada", () => {
  const entrada: EntradaDeGrupo = {
    organizationId: ORG, channelSessionId: "s", groupChatId: "1@g.us", direction: "inbound",
    externalId: "e", type: "text", body: "oi", mediaUrl: null, mediaMime: null,
    sentAt: "2026-12-16T12:00:00.000Z", remetente: null, rawType: "chat",
  };
  const base = (): IngestDeGrupoDb => ({
    grupoLigado: async () => ({ id: "g", subject: "Cliente A", contactId: "c", conversationId: "v" }),
    criarContatoDoGrupo: async () => "c",
    criarConversaDoGrupo: async () => "v",
    vincular: async () => {},
    inserirMensagem: async () => "ok",
    marcarConversa: async () => {},
    reabrirSeFechada: async () => {},
  });
  it("pede o card depois de gravar a mensagem", async () => {
    const garantirCard = vi.fn(async () => {});
    await expect(gravarMensagemDeGrupo({ ...base(), garantirCard }, entrada)).resolves.toBe("gravada");
    expect(garantirCard).toHaveBeenCalledWith(ORG, "c", "v", "Cliente A");
  });
  it("falha no card não derruba a mensagem", async () => {
    const garantirCard = vi.fn(async () => { throw new Error("x"); });
    await expect(gravarMensagemDeGrupo({ ...base(), garantirCard }, entrada)).resolves.toBe("gravada");
  });
  it("mensagem repetida não pede card", async () => {
    const garantirCard = vi.fn(async () => {});
    await gravarMensagemDeGrupo({ ...base(), inserirMensagem: async () => "duplicada", garantirCard }, entrada);
    expect(garantirCard).not.toHaveBeenCalled();
  });
});
