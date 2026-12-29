/** Validação do upload outbound (Onda 2). Allowlist por categoria + cap 50MB. */
import { MAX_MEDIA_BYTES } from "@/lib/messaging/media/types";

export type MessageKind = "image" | "video" | "audio" | "document";

/**
 * Posse do objeto no bucket: o path DEVE estar sob {org}/{conversation}/
 * (chaves do Storage são literais — sem semântica de traversal).
 *
 * Morava dentro do módulo de transporte do provider legado e não tinha nada a
 * ver com o canal: valida um path do NOSSO Storage, antes de qualquer coisa
 * tocar um provider. Ficar lá obrigava o handler de envio a importar do módulo
 * do provider — o acoplamento que o invariante 1 de
 * `docs/doctrine/restricao-de-canal.md` proíbe.
 */
export function isMediaPathOwnedBy(path: string, orgId: string, conversationId: string): boolean {
  const prefixo = `${orgId}/${conversationId}/`;
  if (!path.startsWith(prefixo)) return false;
  // O prefixo sozinho não prova posse: `{org}/{conv}/../../{outra}/x` começa certo e,
  // se o Storage resolver o `..`, aponta para o arquivo de outra conversa ou organização.
  // Só segmento de nome comum depois do prefixo — nada de `..`, `.`, vazio ou barra invertida.
  const resto = path.slice(prefixo.length);
  if (resto.includes("\\")) return false;
  return resto.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

const DOCUMENT_MIMES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/csv",
  "application/zip",
]);

/**
 * Classe de mídia a partir do MIME — o MESMO corte que a validação do upload
 * faz, exposto para o render.
 *
 * A nota interna (issue #1863, F3) guarda só o mime GRAVADO, sem coluna `type`
 * como `messages`: uma coluna que espelha esta função é coluna que pode divergir
 * da função. Quem renderiza o anexo da nota chama isto — e como é a mesma
 * função, um mime aceito no upload é necessariamente renderizado depois.
 *
 * `null` = mime que o upload NÃO aceita: quem renderiza cai em documento, que é
 * o fallback que sempre dá para baixar o arquivo.
 */
export function kindFromMime(mime: string): MessageKind | null {
  const base = (mime || "").split(";")[0]!.trim().toLowerCase();
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("video/")) return "video";
  if (base.startsWith("audio/")) return "audio";
  if (DOCUMENT_MIMES.has(base)) return "document";
  return null;
}

type Ok = { ok: true; kind: MessageKind };
type Fail = { ok: false; code: "unsupported_media_type" | "payload_too_large" | "validation_failed"; message: string };

export function validateOutboundMedia(mime: string, sizeBytes: number): Ok | Fail {
  if (!sizeBytes || sizeBytes <= 0) {
    return { ok: false, code: "validation_failed", message: "Arquivo vazio." };
  }
  if (sizeBytes > MAX_MEDIA_BYTES) {
    return { ok: false, code: "payload_too_large", message: "Arquivo acima de 50MB." };
  }
  const kind = kindFromMime(mime);
  if (kind) return { ok: true, kind };
  return { ok: false, code: "unsupported_media_type", message: "Tipo de arquivo não suportado." };
}

function comeca(bytes: Uint8Array, assinatura: readonly number[], desde = 0): boolean {
  return bytes.length >= desde + assinatura.length && assinatura.every((b, i) => bytes[desde + i] === b);
}

function texto(bytes: Uint8Array, de: number, ate: number): string {
  let s = "";
  for (const b of bytes.subarray(de, ate)) s += String.fromCharCode(b);
  return s;
}

/** Foto de verdade, pela assinatura do arquivo (não pelo tipo que quem sobe declarou). */
function ehFoto(bytes: Uint8Array): boolean {
  return (
    comeca(bytes, [0xff, 0xd8, 0xff]) || // jpeg
    comeca(bytes, [0x89, 0x50, 0x4e, 0x47]) || // png
    texto(bytes, 0, 4) === "GIF8" ||
    (texto(bytes, 0, 4) === "RIFF" && texto(bytes, 8, 12) === "WEBP") ||
    texto(bytes, 4, 8) === "ftyp" || // heic, heif, avif
    texto(bytes, 0, 2) === "BM" ||
    comeca(bytes, [0x49, 0x49, 0x2a, 0x00]) || // tiff
    comeca(bytes, [0x4d, 0x4d, 0x00, 0x2a])
  );
}

/**
 * Página ou desenho em XML/HTML: começa por `<`. Nenhum vídeo, áudio, PDF, zip ou
 * documento do Office começa assim. Só o COMEÇO conta: um documento legítimo pode
 * trazer XML no meio.
 */
function parecePagina(bytes: Uint8Array): boolean {
  const inicio = texto(bytes, 0, 256).replace(/^(\u00ef\u00bb\u00bf|\u00ff\u00fe|\u00fe\u00ff)/, "");
  return /^[\s\0]*</.test(inicio);
}

const PODE_COMECAR_COMO_PAGINA = new Set([
  "text/plain",
  "text/csv",
  "application/vnd.ms-excel",
  "application/msword",
]);

/**
 * O CONTEÚDO confere com o tipo declarado? Vem depois de `validateOutboundMedia`,
 * que só olha o rótulo: `file.type` é escolhido por quem sobe o arquivo.
 *
 * Imagem precisa ser foto pela assinatura (SVG não é: é texto que o navegador
 * executa). Nos demais tipos basta não ser uma página disfarçada. Texto, CSV e os
 * formatos antigos do Office passam: muito sistema exporta `.xls` e `.doc` como
 * tabela HTML, e todos são servidos como download.
 */
export function conteudoConfere(mime: string, bytes: Uint8Array): boolean {
  const base = (mime || "").split(";")[0]!.trim().toLowerCase();
  if (base.startsWith("image/")) return ehFoto(bytes);
  if (PODE_COMECAR_COMO_PAGINA.has(base)) return true;
  return !parecePagina(bytes);
}
