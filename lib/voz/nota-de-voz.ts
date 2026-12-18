/**
 * PC-084 — o MP3 da ElevenLabs vira nota de voz do WhatsApp (ogg/opus, mono).
 *
 * Converter UMA vez, ao gravar a fala, pelo mesmo motivo de
 * `lib/messaging/media/voice-transcode.ts`: todo canal recebe um arquivo que já
 * está no formato aceito (o oficial recusa `audio/mpeg` como nota de voz), e o
 * envio no turno não gasta processamento nenhum.
 *
 * O `ffmpeg` está na imagem do app (`Dockerfile`, `apk add ffmpeg`).
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MIME_DA_NOTA_DE_VOZ = "audio/ogg;codecs=opus";
const TETO_MS = 30_000;

export type RodarFfmpeg = (args: string[], cwd: string) => Promise<void>;

const rodarFfmpeg: RodarFfmpeg = (args, cwd) =>
  new Promise<void>((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-nostdin", "-y", ...args], { cwd });
    let erro = "";
    const relogio = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("ffmpeg_timeout"));
    }, TETO_MS);
    proc.stderr?.on("data", (d: Buffer) => {
      erro = (erro + d.toString()).slice(-400);
    });
    proc.on("error", (e) => {
      clearTimeout(relogio);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(relogio);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg_exit_${code}: ${erro}`));
    });
  });

/** Os argumentos do ffmpeg. Exportado para o teste (sem rodar ffmpeg). */
export function argumentosDaConversao(entrada: string, saida: string): string[] {
  return ["-i", entrada, "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", saida];
}

export async function mp3ParaNotaDeVoz(mp3: Buffer, rodar: RodarFfmpeg = rodarFfmpeg): Promise<Buffer> {
  const pasta = await mkdtemp(join(tmpdir(), "audio-pronto-"));
  try {
    await writeFile(join(pasta, "entrada.mp3"), mp3);
    await rodar(argumentosDaConversao("entrada.mp3", "saida.ogg"), pasta);
    const ogg = await readFile(join(pasta, "saida.ogg"));
    if (ogg.length === 0) throw new Error("ffmpeg_saida_vazia");
    return ogg;
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}
