/**
 * A MÍDIA DA AGENDA DOS GRUPOS (PC-092): o arquivo que vai para o grupo (áudio,
 * imagem, vídeo, PDF ou outro documento) é guardado no bucket PRIVADO
 * `whatsapp-media`, na pasta da organização, e o link é assinado só na hora do
 * envio (nada de link que vence parado numa postagem programada para daqui a
 * 50 dias).
 *
 * Três jeitos de chegar o arquivo, para servir à tela e ao conector da agência
 * (que só fala JSON):
 *   - multipart `file` (a tela);
 *   - `{ base64, mime, nome }` (arquivo pequeno mandado pelo conector);
 *   - `{ url, nome? }` (o servidor baixa). A URL passa pela mesma guarda de
 *     SSRF da mídia externa a CADA salto de redirecionamento (no máximo 3), e o
 *     download para no teto de tamanho.
 */
import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { assertUrlDeMidiaSegura } from "@/lib/messaging/media/url-de-midia-externa";

import { pastaDaAgenda, TAMANHO_MAX_MIDIA, tipoDoMime } from "./regras";

export const BUCKET = "whatsapp-media";
const MAX_SALTOS = 3;
const TEMPO_MAX_MS = 60_000;

const EXTENSAO: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

export class ErroDaMidia extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** O mime do cabeçalho, sem parâmetros, ou `application/octet-stream`. */
export function mimeLimpo(bruto: string | null | undefined): string {
  const m = (bruto ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z]+\/[a-z0-9.+-]+$/.test(m) ? m : "application/octet-stream";
}

/** Baixa a URL com a guarda de SSRF em cada salto, até o teto de tamanho. */
export async function baixarUrl(
  url: string,
  deps: { fetch?: typeof fetch; guarda?: (u: string) => Promise<void> } = {},
): Promise<{ bytes: Uint8Array; mime: string }> {
  const f = deps.fetch ?? fetch;
  const guarda = deps.guarda ?? assertUrlDeMidiaSegura;
  let atual = url;
  for (let salto = 0; salto <= MAX_SALTOS; salto++) {
    try {
      await guarda(atual);
    } catch {
      throw new ErroDaMidia("Endereço não permitido para baixar o arquivo.", 400);
    }
    const res = await f(atual, { redirect: "manual", signal: AbortSignal.timeout(TEMPO_MAX_MS) });
    if (res.status >= 300 && res.status < 400) {
      const proximo = res.headers.get("location");
      if (!proximo) throw new ErroDaMidia("O endereço redirecionou sem destino.", 400);
      atual = new URL(proximo, atual).toString();
      continue;
    }
    if (!res.ok || !res.body) throw new ErroDaMidia(`Não consegui baixar o arquivo (${res.status}).`, 400);
    const declarado = Number(res.headers.get("content-length") ?? "0");
    if (declarado > TAMANHO_MAX_MIDIA) throw new ErroDaMidia("O arquivo passa de 64 MB.", 413);
    const partes: Uint8Array[] = [];
    let total = 0;
    const leitor = res.body.getReader();
    for (;;) {
      const { value, done } = await leitor.read();
      if (done) break;
      total += value.byteLength;
      if (total > TAMANHO_MAX_MIDIA) {
        await leitor.cancel().catch(() => undefined);
        throw new ErroDaMidia("O arquivo passa de 64 MB.", 413);
      }
      partes.push(value);
    }
    const bytes = new Uint8Array(total);
    let pos = 0;
    for (const p of partes) {
      bytes.set(p, pos);
      pos += p.byteLength;
    }
    return { bytes, mime: mimeLimpo(res.headers.get("content-type")) };
  }
  throw new ErroDaMidia("Redirecionamentos demais.", 400);
}

export interface MidiaGuardada {
  midia_path: string;
  midia_mime: string;
  tipo: ReturnType<typeof tipoDoMime>;
  nome_arquivo: string;
  bytes: number;
}

/** Guarda o arquivo na pasta da organização. */
export async function guardarMidia(
  admin: SupabaseClient,
  org: string,
  arquivo: { bytes: Uint8Array; mime: string; nome?: string | null },
): Promise<MidiaGuardada> {
  if (arquivo.bytes.byteLength === 0) throw new ErroDaMidia("Arquivo vazio ou base64 inválido.", 400);
  if (arquivo.bytes.byteLength > TAMANHO_MAX_MIDIA) throw new ErroDaMidia("O arquivo passa de 64 MB.", 413);
  const mime = mimeLimpo(arquivo.mime);
  const ext = EXTENSAO[mime] ?? (arquivo.nome?.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase() ?? "bin");
  const caminho = `${pastaDaAgenda(org)}${randomUUID()}.${ext}`;
  const { error } = await admin.storage
    .from(BUCKET)
    .upload(caminho, Buffer.from(arquivo.bytes), { contentType: mime, upsert: false });
  if (error) throw new ErroDaMidia("Não consegui guardar o arquivo.", 500);
  // Só letras, números, espaço e . _ - (o nome vai ao WhatsApp e vem de URL ou upload).
  const limpo = (arquivo.nome ?? "").normalize("NFC").replace(/[^\p{L}\p{N} ._-]+/gu, "").trim();
  const nome = (limpo || `arquivo.${ext}`).slice(0, 200);
  return { midia_path: caminho, midia_mime: mime, tipo: tipoDoMime(mime), nome_arquivo: nome, bytes: arquivo.bytes.byteLength };
}

/** O caminho é da pasta da agenda DESTA organização (nunca de outra, nem da mídia das conversas)? */
export function caminhoDaOrganizacao(caminho: string, org: string): boolean {
  return caminho.startsWith(pastaDaAgenda(org)) && !caminho.includes("..") && !caminho.includes("//");
}

/** O link assinado para o canal baixar na hora do envio (1 hora). */
export async function assinarParaEnvio(admin: SupabaseClient, caminho: string): Promise<string> {
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(caminho, 60 * 60);
  if (error || !data?.signedUrl) throw new Error("Não consegui preparar o link do arquivo.");
  return data.signedUrl;
}
