import { describe, expect, it } from "vitest";

import {
  FUSO_PADRAO_DA_ABERTURA,
  JOBS_DA_ABERTURA,
  bolhaPodeSerAbertura,
  fraseDaAbertura,
  periodoDoDia,
} from "@/lib/voz/abertura";
import { configAudioPronto } from "@/lib/voz/config";

/**
 * PC-091 — abertura garantida no primeiro contato. Só a parte pura: a chave, a frase da
 * hora e quais bolhas podem virar a abertura. A troca no envio (adapter) é coberta pela
 * revisão e pela prova com lead real.
 */

const FRASES = {
  manha: "Bom dia! Eu sou a Alice da equipe. Como posso te chamar?",
  tarde: "Boa tarde! Eu sou a Alice da equipe. Como posso te chamar?",
  noite: "Boa noite! Eu sou a Alice da equipe. Como posso te chamar?",
};
const ligada = { audio_pronto: { ligado: true, abertura: { ligada: true, ...FRASES } } };

describe("a chave da abertura", () => {
  it("nasce desligada e não muda quem já tinha o áudio pronto", () => {
    expect(configAudioPronto({ audio_pronto: { ligado: true } }).abertura).toBeUndefined();
    expect(configAudioPronto({ audio_pronto: { ligado: true, sem_nome: true } }).ligado).toBe(true);
    expect(fraseDaAbertura(configAudioPronto({ audio_pronto: { ligado: true } }), new Date(), FUSO_PADRAO_DA_ABERTURA)).toBeNull();
  });

  it("precisa das duas chaves: áudio pronto desligado = sem abertura", () => {
    const so = configAudioPronto({ audio_pronto: { ligado: false, abertura: { ligada: true, ...FRASES } } });
    expect(fraseDaAbertura(so, new Date(), FUSO_PADRAO_DA_ABERTURA)).toBeNull();
    const desl = configAudioPronto({ audio_pronto: { ligado: true, abertura: { ligada: false, ...FRASES } } });
    expect(fraseDaAbertura(desl, new Date(), FUSO_PADRAO_DA_ABERTURA)).toBeNull();
  });

  it("frase vazia ou faltando invalida a configuração inteira (vira desligada)", () => {
    const sem = configAudioPronto({ audio_pronto: { ligado: true, abertura: { ligada: true, manha: "", tarde: "x", noite: "y" } } });
    expect(sem.ligado).toBe(false);
  });
});

describe("a frase da hora, no fuso da empresa", () => {
  const cfg = configAudioPronto(ligada);
  // 14h00 UTC = 11h00 em São Paulo; 15h00 UTC = 12h00; 21h00 UTC = 18h00.
  it("manhã até 11h59, tarde até 17h59, noite depois", () => {
    expect(fraseDaAbertura(cfg, new Date("2026-12-20T14:59:00Z"), "America/Sao_Paulo")).toBe(FRASES.manha);
    expect(fraseDaAbertura(cfg, new Date("2026-12-20T15:00:00Z"), "America/Sao_Paulo")).toBe(FRASES.tarde);
    expect(fraseDaAbertura(cfg, new Date("2026-12-20T20:59:00Z"), "America/Sao_Paulo")).toBe(FRASES.tarde);
    expect(fraseDaAbertura(cfg, new Date("2026-12-20T21:00:00Z"), "America/Sao_Paulo")).toBe(FRASES.noite);
    expect(fraseDaAbertura(cfg, new Date("2026-12-21T02:59:00Z"), "America/Sao_Paulo")).toBe(FRASES.noite);
    expect(fraseDaAbertura(cfg, new Date("2026-12-21T03:00:00Z"), "America/Sao_Paulo")).toBe(FRASES.manha);
  });

  it("fuso desconhecido cai no padrão em vez de quebrar o turno", () => {
    expect(periodoDoDia(new Date("2026-12-20T15:00:00Z"), "Fuso/Inexistente")).toBe("tarde");
  });
});

describe("qual bolha pode virar a abertura", () => {
  const bolha = { seq: 1, body: "Boa tarde! Que bom que você veio. Como posso te chamar?" };

  it("só a 1ª bolha de texto livre do turno de atendimento", () => {
    expect(bolhaPodeSerAbertura(bolha, "inbound_turn")).toBe(true);
    expect(bolhaPodeSerAbertura({ ...bolha, seq: 2 }, "inbound_turn")).toBe(false);
    expect(bolhaPodeSerAbertura({ ...bolha, seq: 0 }, "inbound_turn")).toBe(false);
    expect(bolhaPodeSerAbertura({ ...bolha, template: { name: "x" } }, "inbound_turn")).toBe(false);
    expect(bolhaPodeSerAbertura({ ...bolha, media: { storagePath: "x" } }, "inbound_turn")).toBe(false);
    expect(bolhaPodeSerAbertura({ ...bolha, body: "  " }, "inbound_turn")).toBe(false);
  });

  it("follow-up, retomada pela equipe e resposta aprovada nunca viram abertura", () => {
    for (const kind of ["followup_turn", "case_reply_turn", "approved_reply", "transactional_delivery", ""]) {
      expect(bolhaPodeSerAbertura(bolha, kind)).toBe(false);
    }
    expect(JOBS_DA_ABERTURA).toEqual(["inbound_turn"]);
  });
});
