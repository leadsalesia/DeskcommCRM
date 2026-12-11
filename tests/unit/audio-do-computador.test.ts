import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

/**
 * PC-074 — áudio escolhido no computador sai como nota de voz "gravada na hora".
 *
 * O que estes casos prendem:
 * - qualquer áudio (mp3, m4a, wav…) é SEMPRE convertido para ogg/opus mono no
 *   formato da nota de voz, sem depender da chave do PC-043 — sem isso o canal
 *   oficial e o parceiro entregam música, não a bolha de voz;
 * - falha é erro, nunca o original enviado em silêncio;
 * - o que não é áudio é recusado;
 * - a rota só toma esse caminho quando o composer pede (`como=nota_de_voz`), e o
 *   caminho de sempre (gravação, foto, documento) fica byte a byte igual.
 */
import {
  ARGS_FORMATO_WHATSAPP,
  VOICE_MIME,
  converterArquivoEmNotaDeVoz,
  DURACAO_MAXIMA_DO_ARQUIVO_S,
  duracaoDoOggOpus,
  ehArquivoDeAudio,
  ehSemTipo,
} from "@/lib/messaging/media/voice-transcode";

describe("PC-074: o que é áudio", () => {
  it("aceita os formatos que um operador tem no computador", () => {
    for (const m of [
      "audio/mpeg",
      "audio/mp4",
      "audio/x-m4a",
      "audio/wav",
      "audio/ogg",
      "audio/aac",
      "audio/amr",
    ]) {
      expect(ehArquivoDeAudio(m)).toBe(true);
    }
  });
  it("recusa imagem, vídeo comum e documento", () => {
    for (const m of ["image/jpeg", "video/mp4", "application/pdf"]) {
      expect(ehArquivoDeAudio(m)).toBe(false);
    }
  });
});

describe("PC-074: arquivo sem tipo (Windows: .amr, .opus)", () => {
  it("sem tipo ou octet-stream passa para o ffmpeg decidir pelos bytes", () => {
    expect(ehArquivoDeAudio("")).toBe(true);
    expect(ehArquivoDeAudio("application/octet-stream")).toBe(true);
    expect(ehSemTipo("application/pdf")).toBe(false);
  });
  it("na rota, só o caminho 'como gravado' deixa o sem-tipo chegar à conversão", () => {
    const fonte = readFileSync(
      join(process.cwd(), "app/api/v1/conversations/[id]/media/route.ts"),
      "utf8",
    );
    expect(fonte).toMatch(/comoNotaDeVoz && ehSemTipo\(mime\) \? "audio\/ogg" : mime/);
  });
});

describe("PC-074: a conversão de um arquivo", () => {
  it("usa os argumentos da nota de voz (mono, opus 32 kbps, quadros de 20 ms) e devolve ogg/opus", async () => {
    const run = vi.fn(async (args: string[], cwd: string) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(cwd, "voz.ogg"), "OggS-falso");
      expect(args).toEqual([
        "-protocol_whitelist",
        "file",
        "-i",
        join(cwd, "entrada"),
        "-t",
        "901",
        ...ARGS_FORMATO_WHATSAPP,
        join(cwd, "voz.ogg"),
      ]);
    });
    const r = await converterArquivoEmNotaDeVoz(
      { buffer: Buffer.from("mp3"), mime: "audio/mpeg" },
      { run },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ ok: true, buffer: Buffer.from("OggS-falso"), mime: VOICE_MIME });
  });

  it("converte também o ogg que já veio pronto: o conteúdo pode ser música estéreo", async () => {
    const run = vi.fn(async (_args: string[], cwd: string) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(cwd, "voz.ogg"), "x");
    });
    await converterArquivoEmNotaDeVoz({ buffer: Buffer.from("ogg"), mime: "audio/ogg" }, { run });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("ffmpeg falhando é ERRO, não o original", async () => {
    const run = vi.fn(async () => {
      throw new Error("ffmpeg_exit_1");
    });
    const r = await converterArquivoEmNotaDeVoz(
      { buffer: Buffer.from("mp3"), mime: "audio/mpeg" },
      { run },
    );
    expect(r).toEqual({ ok: false, motivo: "falhou" });
  });

  it("não é áudio: recusa sem chamar o ffmpeg", async () => {
    const run = vi.fn();
    const r = await converterArquivoEmNotaDeVoz(
      { buffer: Buffer.from("pdf"), mime: "application/pdf" },
      { run },
    );
    expect(r).toEqual({ ok: false, motivo: "nao_e_audio" });
    expect(run).not.toHaveBeenCalled();
  });

  it("arquivo vazio é falha", async () => {
    const run = vi.fn();
    const r = await converterArquivoEmNotaDeVoz(
      { buffer: Buffer.alloc(0), mime: "audio/mpeg" },
      { run },
    );
    expect(r.ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("PC-074: a rota de upload", () => {
  const fonte = readFileSync(
    join(process.cwd(), "app/api/v1/conversations/[id]/media/route.ts"),
    "utf8",
  );

  it("só converte como arquivo quando o composer pede", () => {
    expect(fonte).toMatch(/form\?\.get\("como"\) === "nota_de_voz"/);
    expect(fonte).toMatch(/if \(comoNotaDeVoz\)/);
    expect(fonte).toMatch(/converterArquivoEmNotaDeVoz\(/);
  });

  it("falha na conversão devolve erro ao operador, não guarda o original", () => {
    const bloco = fonte.slice(
      fonte.indexOf('"nota_de_voz"'),
      fonte.indexOf("Nota de voz gravada no browser"),
    );
    expect(bloco).toMatch(/if \(!convertido\.ok\)/);
    expect(bloco).toMatch(/return fail\(/);
    // O que se guarda é o convertido; o bruto só entra na conversão.
    expect(bloco).toMatch(/buffer: convertido\.buffer/);
    expect(bloco).not.toMatch(/guardar\(\{[^}]*buffer: bruto/);
  });

  it("o caminho de sempre continua passando pela chave do PC-043", () => {
    expect(fonte).toMatch(
      /transcodificarNotaDeVoz\(\{ buffer: bruto, mime \}, \{\}, \{ formatoWhatsapp \}\)/,
    );
  });
});

const temLibopus = (() => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  return r.status === 0 && /libopus/.test(r.stdout ?? "") && /libmp3lame/.test(r.stdout ?? "");
})();

describe.skipIf(!temLibopus)("PC-074: com o ffmpeg de verdade", () => {
  it("um mp3 estéreo de 44,1 kHz sai nota de voz: OggS, OpusHead, mono", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc074-"));
    try {
      const entrada = join(dir, "musica.mp3");
      const g = spawnSync(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=330:sample_rate=44100:duration=5",
          "-ac",
          "2",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "192k",
          entrada,
        ],
        { encoding: "utf8" },
      );
      expect(g.status).toBe(0);
      const r = await converterArquivoEmNotaDeVoz({
        buffer: readFileSync(entrada),
        mime: "audio/mpeg",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.mime).toBe(VOICE_MIME);
      expect(r.buffer.subarray(0, 4).toString("latin1")).toBe("OggS");
      const cabeca = r.buffer.indexOf("OpusHead");
      expect(cabeca).toBeGreaterThan(0);
      expect(r.buffer[cabeca + 9]).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bytes que não são áudio de verdade dão falha, mesmo com mime de áudio", async () => {
    const r = await converterArquivoEmNotaDeVoz({
      buffer: Buffer.from("isto não é um mp3"),
      mime: "audio/mpeg",
    });
    expect(r).toEqual({ ok: false, motivo: "falhou" });
  });
});

describe.skipIf(!temLibopus)("PC-074: áudio longo é recusado, nunca cortado em silêncio", () => {
  it("a duração lida pelos bytes bate com o áudio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc074-d-"));
    try {
      const entrada = join(dir, "curto.mp3");
      spawnSync("ffmpeg", [
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=330:sample_rate=44100:duration=7",
        "-c:a",
        "libmp3lame",
        entrada,
      ]);
      const r = await converterArquivoEmNotaDeVoz({
        buffer: readFileSync(entrada),
        mime: "audio/mpeg",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const d = duracaoDoOggOpus(r.buffer);
      expect(d).not.toBeNull();
      expect(Math.abs((d ?? 0) - 7)).toBeLessThan(0.2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acima do teto: longo_demais, nada devolvido", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc074-l-"));
    try {
      const entrada = join(dir, "longo.mp3");
      // 15 min e meio de silêncio a 8 kbps: pequeno, e passa do teto.
      const g = spawnSync("ffmpeg", [
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `anullsrc=r=8000:cl=mono`,
        "-t",
        String(DURACAO_MAXIMA_DO_ARQUIVO_S + 30),
        "-c:a",
        "libmp3lame",
        "-b:a",
        "8k",
        entrada,
      ]);
      expect(g.status).toBe(0);
      const r = await converterArquivoEmNotaDeVoz({
        buffer: readFileSync(entrada),
        mime: "audio/mpeg",
      });
      expect(r).toEqual({ ok: false, motivo: "longo_demais" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
