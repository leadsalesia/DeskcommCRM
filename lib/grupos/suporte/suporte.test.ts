import { describe, expect, it } from "vitest";

import { configSuporteNosGrupos, fichaDaEtapa } from "./config";
import { esperaEmMs, RESPOSTA_DO_AJUSTE, textoParaOGrupo } from "./decidir";

describe("config do suporte nos grupos", () => {
  it("desligado de fábrica e com forma estranha", () => {
    expect(configSuporteNosGrupos(null).ligado).toBe(false);
    expect(configSuporteNosGrupos({ suporte_nos_grupos: { ligado: "sim" } }).ligado).toBe(false);
  });
  it("menções viram só dígitos", () => {
    const c = configSuporteNosGrupos({ suporte_nos_grupos: { ligado: true, mencoes: ["+55 (31) 99999-0000", "x"] } });
    expect(c.mencoes).toEqual(["5531999990000"]);
  });
  it("ficha casa pela etapa sem acento nem caixa", () => {
    expect(fichaDaEtapa({ "Bórbora": "ficha B" }, "borbora")).toBe("ficha B");
    expect(fichaDaEtapa({ Samantha: "  " }, "Samantha")).toBeNull();
    expect(fichaDaEtapa({ Samantha: "s" }, null)).toBeNull();
  });
});

describe("o que vai ao grupo", () => {
  it("dúvida responde o passo a passo", () => {
    expect(textoParaOGrupo({ tipo: "duvida", resposta: "Abra o Inbox.", proposta_de_ajuste: "" }, [])).toBe("Abra o Inbox.");
  });
  it("ajuste usa o aviso natural da IA e marca o time", () => {
    expect(
      textoParaOGrupo({ tipo: "ajuste", resposta: "Vi aqui, já estamos olhando.", proposta_de_ajuste: "p" }, ["5531999990000"]),
    ).toBe("Vi aqui, já estamos olhando. @5531999990000");
  });
  it("aviso longo ou de várias linhas cai no texto padrão", () => {
    expect(textoParaOGrupo({ tipo: "ajuste", resposta: "x".repeat(201), proposta_de_ajuste: "" }, [])).toBe(RESPOSTA_DO_AJUSTE);
    expect(textoParaOGrupo({ tipo: "ajuste", resposta: "linha 1\nlinha 2", proposta_de_ajuste: "" }, [])).toBe(RESPOSTA_DO_AJUSTE);
  });
  it("ajuste sem aviso da IA cai no texto padrão e marca o time", () => {
    expect(textoParaOGrupo({ tipo: "ajuste", resposta: "", proposta_de_ajuste: "p" }, ["5531999990000"])).toBe(
      `${RESPOSTA_DO_AJUSTE} @5531999990000`,
    );
  });
  it("nada não responde", () => {
    expect(textoParaOGrupo({ tipo: "nada", resposta: "x", proposta_de_ajuste: "" }, [])).toBeNull();
  });
  it("espera fica entre 2 e 5 minutos", () => {
    expect(esperaEmMs(0)).toBe(120_000);
    expect(esperaEmMs(1)).toBeLessThanOrEqual(300_000);
    expect(esperaEmMs(0.5)).toBe(210_000);
  });
});

