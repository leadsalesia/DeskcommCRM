/**
 * MediaSource do WAHA: baixa o binário hospedado pelo container WAHA.
 *
 * O WAHA anuncia seu endereço INTERNO (ex.: localhost:3000 dentro do container,
 * mapeado p/ 3030 no host), então da URL do webhook só se aproveita o NOME DO
 * ARQUIVO. O resto é montado aqui: a base vem de WAHA_API_BASE_URL e o diretório é
 * `/api/files/<sessão>/`, com a sessão que o CRM tem gravada para a conexão. A
 * futura MetaMediaSource implementa a mesma assinatura via media_id + Graph API.
 */
import { nomeDaSessaoCabeNoWaha } from "@/lib/channels/nome-da-sessao";
import {
  MAX_MEDIA_BYTES,
  MediaTooLargeError,
  type FetchedMedia,
} from "@/lib/messaging/media/types";

const FETCH_TIMEOUT_MS = 30_000;

/** O arquivo da sessão, na base configurada; `null` quando a URL não é de lá. */
function enderecoDoArquivo(mediaUrl: string, sessionRef: string): string | null {
  try {
    const partes = new URL(mediaUrl, process.env.WAHA_API_BASE_URL).pathname.split("/");
    const [vazio, api, files, sessao, arquivo] = partes;
    if (partes.length !== 5 || vazio !== "" || api !== "api" || files !== "files") return null;
    if (sessao !== sessionRef || !nomeDaSessaoCabeNoWaha(sessionRef)) return null;
    if (!arquivo || !/^[^/\\\0]+$/.test(decodeURIComponent(arquivo))) return null;
    return new URL(`/api/files/${sessao}/${arquivo}`, process.env.WAHA_API_BASE_URL).toString();
  } catch {
    return null;
  }
}

export async function fetchWahaMedia(
  mediaUrl: string,
  hintMime: string | null | undefined,
  sessionRef: string,
): Promise<FetchedMedia> {
  const url = enderecoDoArquivo(mediaUrl, sessionRef);
  if (!url) throw new Error("waha_media_untrusted_host");

  const apiKey = process.env.WAHA_API_KEY;
  const res = await fetch(url, {
    headers: apiKey ? { "X-Api-Key": apiKey } : {},
    // O WAHA serve o arquivo direto: um 3xx aqui é erro, não caminho.
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`waha_media_${res.status}`);

  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_MEDIA_BYTES) throw new MediaTooLargeError();

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.byteLength > MAX_MEDIA_BYTES) throw new MediaTooLargeError();

  const mime = res.headers.get("content-type") || hintMime || "application/octet-stream";
  return { buffer, mime };
}
