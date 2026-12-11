import { describe, expect, it } from "vitest";

import { ehArquivoOgg } from "./ogg";

describe("PC-075 — o áudio do passo é OGG pelos bytes", () => {
  it("começa com OggS → aceito", () => {
    expect(ehArquivoOgg(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]))).toBe(true);
  });
  it("mp3 (ID3) renomeado para .ogg → recusado", () => {
    expect(ehArquivoOgg(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]))).toBe(false);
  });
  it("arquivo curto ou vazio → recusado", () => {
    expect(ehArquivoOgg(new Uint8Array([0x4f, 0x67]))).toBe(false);
    expect(ehArquivoOgg(new Uint8Array([]))).toBe(false);
  });
});
