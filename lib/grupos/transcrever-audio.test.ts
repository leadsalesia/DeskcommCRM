import { describe, expect, it } from "vitest";

import { configAudioDosGrupos, deveTranscreverAudioDeGrupo } from "./transcrever-audio";

const ligado = configAudioDosGrupos({
  transcrever_audio_dos_grupos: { ligado: true, ignorar_telefones: ["+55 (31) 99999-0000", "x"], ignorar_lids: ["123456789012345"] },
});

function audio(direction: string, phone?: string) {
  return { type: "audio", direction, metadata: phone ? { group_sender: { phone } } : {} };
}

describe("transcrever áudio dos grupos", () => {
  it("desligada de fábrica e com forma estranha", () => {
    expect(configAudioDosGrupos(null).ligado).toBe(false);
    expect(configAudioDosGrupos({ transcrever_audio_dos_grupos: { ligado: "sim" } }).ligado).toBe(false);
    expect(deveTranscreverAudioDeGrupo(configAudioDosGrupos({}), audio("inbound", "5531988887777"))).toBe(false);
  });
  it("telefones da equipe viram só dígitos", () => {
    expect(ligado.ignorarTelefones).toEqual(["5531999990000"]);
  });
  it("áudio que chega de fora da equipe é transcrito", () => {
    expect(deveTranscreverAudioDeGrupo(ligado, audio("inbound", "5531988887777"))).toBe(true);
    expect(deveTranscreverAudioDeGrupo(ligado, audio("inbound"))).toBe(true);
  });
  it("áudio da equipe não é transcrito (o que sai e o de telefone da lista)", () => {
    expect(deveTranscreverAudioDeGrupo(ligado, audio("outbound"))).toBe(false);
    expect(deveTranscreverAudioDeGrupo(ligado, audio("inbound", "31999990000"))).toBe(false);
  });
  it("equipe identificada só pelo LID não é transcrita", () => {
    const soLid = (lid: string) => ({ type: "audio", direction: "inbound", metadata: { group_sender: { phone: null, lid } } });
    expect(deveTranscreverAudioDeGrupo(ligado, soLid("123456789012345"))).toBe(false);
    expect(deveTranscreverAudioDeGrupo(ligado, soLid("999999999999999"))).toBe(true);
  });
  it("só áudio: imagem e documento ficam de fora", () => {
    expect(deveTranscreverAudioDeGrupo(ligado, { type: "image", direction: "inbound", metadata: {} })).toBe(false);
    expect(deveTranscreverAudioDeGrupo(ligado, { type: "document", direction: "inbound", metadata: {} })).toBe(false);
  });
});
