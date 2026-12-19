/**
 * A chave "não transcrever o áudio da equipe": quem ela alcança e quem não.
 *
 * O que não pode quebrar: desligada é o comportamento de antes, e o áudio do
 * CLIENTE nunca é alcançado — com a chave ligada ou não.
 */
import { describe, expect, it } from "vitest";

import {
  ehAudioDaEquipe,
  naoTranscreverAudioDaEquipe,
} from "@/lib/messaging/media/audio-da-equipe-config";

describe("naoTranscreverAudioDaEquipe", () => {
  it.each([
    ["settings nulo", null],
    ["sem a chave", { routing: { mode: "round_robin" } }],
    ["chave vazia", { audio_da_equipe: {} }],
    ["texto no lugar do booleano", { audio_da_equipe: { nao_transcrever: "true" } }],
    ["desligada", { audio_da_equipe: { nao_transcrever: false } }],
  ])("%s = desligada (transcreve como antes)", (_rotulo, settings) => {
    expect(naoTranscreverAudioDaEquipe(settings)).toBe(false);
  });

  it("só `nao_transcrever: true` liga", () => {
    expect(naoTranscreverAudioDaEquipe({ audio_da_equipe: { nao_transcrever: true } })).toBe(true);
  });
});

describe("ehAudioDaEquipe", () => {
  it("áudio que SAIU do escritório é da equipe", () => {
    expect(ehAudioDaEquipe({ type: "audio", direction: "outbound" })).toBe(true);
  });

  it.each([
    ["áudio do cliente", { type: "audio", direction: "inbound" }],
    ["áudio sem direção", { type: "audio", direction: null }],
    ["foto da equipe", { type: "image", direction: "outbound" }],
    ["documento da equipe", { type: "document", direction: "outbound" }],
    ["vídeo da equipe", { type: "video", direction: "outbound" }],
  ])("%s não é alcançado", (_rotulo, msg) => {
    expect(ehAudioDaEquipe(msg)).toBe(false);
  });
});
