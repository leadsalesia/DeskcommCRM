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

/**
 * PC-089 — o "microfone de celular": a voz limpa demais soa falsa numa nota de
 * voz. Corta graves e agudos (faixa de telefone), comprime um pouco e mistura
 * um chiado rosa bem baixo. Sem custo: roda na mesma conversão.
 */
export const FILTRO_DE_CELULAR =
  "[0:a]highpass=f=250,lowpass=f=3600,acompressor=threshold=-18dB:ratio=3:attack=5:release=60,volume=1.3[voz];" +
  "anoisesrc=color=pink:amplitude=0.004:sample_rate=48000[chiado];" +
  "[voz][chiado]amix=inputs=2:duration=first:normalize=0[saida]";

/** Os argumentos do ffmpeg. Exportado para o teste (sem rodar ffmpeg). */
export function argumentosDaConversao(entrada: string, saida: string, efeitoCelular = false): string[] {
  const efeito = efeitoCelular ? ["-filter_complex", FILTRO_DE_CELULAR, "-map", "[saida]"] : [];
  return ["-i", entrada, ...efeito, "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", saida];
}

/** Converte qualquer áudio (MP3 da ElevenLabs ou arquivo enviado) em nota de voz. */
export async function mp3ParaNotaDeVoz(
  mp3: Buffer,
  rodar: RodarFfmpeg = rodarFfmpeg,
  opcoes: { efeitoCelular?: boolean } = {},
): Promise<Buffer> {
  const pasta = await mkdtemp(join(tmpdir(), "audio-pronto-"));
  try {
    // Sem extensão de propósito: o ffmpeg reconhece o formato pelo conteúdo.
    await writeFile(join(pasta, "entrada"), mp3);
    await rodar(argumentosDaConversao("entrada", "saida.ogg", opcoes.efeitoCelular === true), pasta);
    const ogg = await readFile(join(pasta, "saida.ogg"));
    if (ogg.length === 0) throw new Error("ffmpeg_saida_vazia");
    return ogg;
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}
