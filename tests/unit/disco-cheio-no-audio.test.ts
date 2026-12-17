import { readFileSync } from "node:fs";

import type * as FsPromises from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * PC-082 — disco cheio no servidor não pode virar "Erro inesperado".
 *
 * Em 16/12/2026 a VPS de produção chegou a 100%. O upload de áudio cria uma
 * pasta temporária ANTES de converter, e o `mkdtemp` estava fora da proteção:
 * a exceção subia solta, a rota respondia 500 sem corpo JSON e a tela dizia
 * "Erro inesperado". Por dois dias nenhum áudio saiu pelo Inbox, em nenhuma
 * organização, enquanto imagem e PDF passavam.
 *
 * O que estes casos prendem: (1) o conversor nunca lança por disco cheio, e diz
 * que foi disco cheio; (2) a rota transforma isso em recusa com frase; (3) o
 * cliente não troca resposta sem corpo por "Erro inesperado"; (4) o erro do
 * microfone volta a ter a frase dele.
 */

const ENOSPC = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("node:fs/promises");
});

async function conversorComDiscoCheio() {
  vi.doMock("node:fs/promises", async (original) => {
    const real = await original<typeof FsPromises>();
    return { ...real, mkdtemp: vi.fn().mockRejectedValue(ENOSPC) };
  });
  return import("@/lib/messaging/media/voice-transcode");
}

describe("o conversor com o disco cheio", () => {
  it("reconhece ENOSPC e EDQUOT como disco cheio, e só eles", async () => {
    const { ehFaltaDeEspaco } = await import("@/lib/messaging/media/voice-transcode");
    expect(ehFaltaDeEspaco(ENOSPC)).toBe(true);
    expect(ehFaltaDeEspaco({ code: "EDQUOT" })).toBe(true);
    expect(ehFaltaDeEspaco({ code: "ENOENT" })).toBe(false);
    expect(ehFaltaDeEspaco(null)).toBe(false);
    expect(ehFaltaDeEspaco(new Error("x"))).toBe(false);
  });

  it("gravação do browser: não lança, devolve o original e marca semEspaco", async () => {
    const { transcodificarNotaDeVoz } = await conversorComDiscoCheio();
    const run = vi.fn();
    const r = await transcodificarNotaDeVoz(
      { buffer: Buffer.from("webm"), mime: "audio/webm;codecs=opus" },
      { run },
      { formatoWhatsapp: true },
    );
    expect(r.semEspaco).toBe(true);
    expect(r.convertido).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("arquivo do computador: não lança e devolve o motivo sem_espaco", async () => {
    const { converterArquivoEmNotaDeVoz } = await conversorComDiscoCheio();
    const r = await converterArquivoEmNotaDeVoz({ buffer: Buffer.from("mp3"), mime: "audio/mpeg" }, { run: vi.fn() });
    expect(r).toEqual({ ok: false, motivo: "sem_espaco" });
  });
});

describe("a rota e a tela", () => {
  const rota = readFileSync("app/api/v1/conversations/[id]/media/route.ts", "utf8");

  it("a rota recusa com frase nos dois caminhos do áudio, em vez de mandar o original", () => {
    expect(rota).toMatch(/convertido\.motivo === "sem_espaco"\) return semEspacoNoServidor/);
    expect(rota).toMatch(/if \(audio\.semEspaco\) return semEspacoNoServidor/);
    expect(rota).toMatch(/"insufficient_storage"/);
  });

  it("o upload no navegador não deixa resposta sem corpo virar SyntaxError", () => {
    const hook = readFileSync("hooks/inbox/useUploadMedia.ts", "utf8");
    expect(hook).toMatch(/res\.json\(\)\.catch\(\(\) => null\)/);
    expect(hook).toMatch(/"upload_sem_resposta"/);
  });

  it("o microfone bloqueado tem frase própria (não passa por showApiError com Error comum)", () => {
    const gravador = readFileSync("components/inbox/composer/AudioRecorder.tsx", "utf8");
    expect(gravador).not.toMatch(/showApiError\(\s*new Error/);
    expect(gravador).toMatch(/toast\.error\(t\("Não consegui acessar o microfone/);
  });
});
