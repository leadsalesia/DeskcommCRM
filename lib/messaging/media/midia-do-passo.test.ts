import { describe, expect, it } from "vitest";

import { classificarMidiaComLegenda } from "./midia-com-legenda";
import { classificarMidiaDoPasso, corpoQueSaiComAMidia } from "./midia-do-passo";
import { corpoDoEnvio } from "@/lib/agent-engine/edge/crm/send-message";

describe("PC-075 — mídia do passo de mensagem do fluxo", () => {
  it.each([
    ["https://x.test/audio/boas-vindas.ogg"],
    ["https://x.test/a.OPUS?token=1"],
    ["https://x.test/a.oga#t"],
  ])("áudio de voz %s → audio/ogg", (url) => {
    expect(classificarMidiaDoPasso(url)).toEqual({ ok: true, type: "audio", mime: "audio/ogg" });
  });

  it("o MIME declarado vence a extensão", () => {
    expect(classificarMidiaDoPasso("https://x.test/sem-extensao", "audio/ogg; codecs=opus")).toMatchObject({ ok: true, type: "audio" });
    expect(classificarMidiaDoPasso("https://x.test/a.ogg", "image/png")).toMatchObject({ ok: true, type: "image" });
  });

  it.each([["https://x.test/a.mp3"], ["https://x.test/a.m4a"], ["https://x.test/a.wav"], ["https://x.test/a.zip"]])(
    "%s é recusado com motivo — nunca vira arquivo genérico",
    (url) => {
      const r = classificarMidiaDoPasso(url);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.motivo).toMatch(/áudio de voz \.ogg/);
    },
  );

  it("imagem e PDF seguem iguais aos de antes", () => {
    expect(classificarMidiaDoPasso("https://x.test/a.png")).toEqual(classificarMidiaComLegenda("https://x.test/a.png"));
    expect(classificarMidiaDoPasso("https://x.test/a.pdf")).toEqual(classificarMidiaComLegenda("https://x.test/a.pdf"));
  });

  it("a ação de automação NÃO ganha áudio (régua dela continua imagem ou PDF)", () => {
    expect(classificarMidiaComLegenda("https://x.test/a.ogg").ok).toBe(false);
  });

  it("áudio sai sem legenda; imagem leva o texto do passo; sem mídia, o texto é a mensagem", () => {
    expect(corpoQueSaiComAMidia("(áudio de boas-vindas)", { type: "audio" })).toBe("");
    expect(corpoQueSaiComAMidia("legenda", { type: "image" })).toBe("legenda");
    expect(corpoQueSaiComAMidia("oi", null)).toBe("oi");
  });

  it("o envio do worker chega ao handler como áudio, com a URL e SEM body", () => {
    const corpo = corpoDoEnvio(
      {
        tenantId: "t",
        leadId: "l",
        jobId: "j",
        seq: 1,
        conversationId: "c",
        body: corpoQueSaiComAMidia("(áudio)", { type: "audio" }),
        media: { url: "https://x.test/a.ogg", mime: "audio/ogg", type: "audio" },
      },
      "k",
    );
    expect(corpo).toMatchObject({ type: "audio", media_url: "https://x.test/a.ogg", media_mime: "audio/ogg" });
    expect("body" in corpo).toBe(false);
  });
});
