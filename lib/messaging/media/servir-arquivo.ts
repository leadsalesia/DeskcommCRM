import { extFromMime } from "@/lib/messaging/media/types";

/**
 * Como um arquivo de conversa é ENTREGUE ao navegador: aberto na tela ou baixado.
 *
 * O arquivo vem de fora (o cliente mandou) e o tipo dele também. Só o que o
 * navegador mostra sem executar nada — foto, vídeo, áudio e PDF — abre na tela;
 * todo o resto desce como download, com tipo neutro. A lista é do que ABRE: tipo
 * novo ou desconhecido cai no download, que sempre dá para usar.
 */
const IMAGENS_QUE_ABREM = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/avif",
  "image/bmp",
]);

function tipoBase(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

/** O navegador pode mostrar este tipo direto na tela? */
export function abreNaTela(mime: string | null | undefined): boolean {
  const base = tipoBase(mime);
  if (!/^[a-z0-9]+\/[a-z0-9.+-]+$/.test(base) || base.endsWith("+xml")) return false;
  return (
    base.startsWith("audio/") ||
    base.startsWith("video/") ||
    base === "application/mp4" || // vídeo do WhatsApp por QR vem com este tipo
    base === "application/pdf" ||
    IMAGENS_QUE_ABREM.has(base)
  );
}

/** Os cabeçalhos da resposta que devolve os BYTES pela origem do próprio CRM. */
export function cabecalhosDoArquivo(mime: string | null | undefined): Record<string, string> {
  const abre = abreNaTela(mime);
  return {
    "Content-Type": abre ? (mime as string) : "application/octet-stream",
    // Com a extensão: sem ela o Word do cliente desce como um arquivo sem tipo.
    "Content-Disposition": abre ? "inline" : `attachment; filename="arquivo.${extFromMime(tipoBase(mime))}"`,
    "X-Content-Type-Options": "nosniff",
  };
}
