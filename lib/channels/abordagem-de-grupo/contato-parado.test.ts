import { describe, expect, it } from "vitest";

import { chamaContatoParado, podeChamarContato } from "./contato-parado";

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
  });
});
