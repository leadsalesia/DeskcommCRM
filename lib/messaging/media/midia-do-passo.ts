/**
 * A MÍDIA DO PASSO DE MENSAGEM DO FOLLOW-UP (PC-075).
 *
 * O passo de mensagem do fluxo aceita o que a ação de automação aceita — imagem ou
 * PDF, com o texto do passo como legenda (`classificarMidiaComLegenda`) — e MAIS
 * uma coisa: o ÁUDIO DE VOZ, que sai como a gravação feita na hora (a bolha de voz
 * do WhatsApp), igual ao áudio gravado pelo microfone no Inbox.
 *
 * ═══ Por que só .ogg/.opus ═══
 *
 * A nota de voz do WhatsApp é OGG/OPUS mono. O canal de QR converte qualquer áudio
 * no servidor, mas o oficial e o parceiro só entregam como voz o que JÁ é opus
 * (`voiceNote: "opus-only"` em `lib/channels/capabilities.ts`): um mp3 chegaria lá
 * como arquivo de música. Aceitar só opus faz o passo sair como voz em TODO canal,
 * em vez de depender de qual número a conversa usa. Quem tem um mp3 converte uma
 * vez (o próprio Inbox, pelo PC-074, já faz isso) e cola o link do .ogg.
 *
 * ═══ O texto do passo NÃO sai com o áudio ═══
 *
 * Nota de voz não tem legenda no WhatsApp. Mandar o texto como legenda gravaria na
 * conversa um texto que o cliente nunca viu. Com áudio, quem envia manda o corpo
 * VAZIO, e o texto do passo fica só como o nome do passo no editor. A frase que
 * deve chegar depois do áudio é o PRÓXIMO passo do fluxo.
 *
 * A ação de automação (`send_whatsapp_message`) continua só com imagem ou PDF: esta
 * régua é do passo do fluxo, e não muda a outra.
 */
import { classificarMidiaComLegenda } from "./midia-com-legenda";

export type TipoDeMidiaDoPasso = "image" | "document" | "audio";

export type ClassificacaoDeMidiaDoPasso =
  | { ok: true; type: TipoDeMidiaDoPasso; mime: string }
  | { ok: false; motivo: string };

/** MIME de voz que todo canal entrega como nota de voz. */
const MIME_DE_VOZ = "audio/ogg";

const EXTENSOES_DE_VOZ = new Set(["ogg", "opus", "oga"]);

function extensaoDaUrl(url: string): string | null {
  let caminho: string;
  try {
    caminho = new URL(url).pathname;
  } catch {
    return null;
  }
  const ultimo = caminho.split("/").pop() ?? "";
  const ponto = ultimo.lastIndexOf(".");
  if (ponto < 0) return null;
  const ext = ultimo.slice(ponto + 1).toLowerCase();
  return ext.length > 0 ? ext : null;
}

/** `true` = esta URL (ou este MIME) é áudio de voz que o passo aceita. */
function ehAudioDeVoz(url: string, mime?: string | null): boolean {
  const declarado = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  if (declarado) return declarado === "audio/ogg" || declarado === "audio/opus";
  const ext = extensaoDaUrl(url);
  return ext !== null && EXTENSOES_DE_VOZ.has(ext);
}

/**
 * Classifica a mídia do passo de mensagem do fluxo: imagem ou PDF (com legenda) ou
 * áudio de voz .ogg/.opus (sem legenda). O resto é recusa de configuração.
 */
export function classificarMidiaDoPasso(
  url: string,
  mime?: string | null,
): ClassificacaoDeMidiaDoPasso {
  if (ehAudioDeVoz(url, mime)) return { ok: true, type: "audio", mime: MIME_DE_VOZ };
  const comLegenda = classificarMidiaComLegenda(url, mime);
  if (comLegenda.ok) return comLegenda;
  return {
    ok: false,
    motivo:
      "A mídia do passo precisa ser uma imagem (jpg, png, webp, gif), um PDF ou um áudio de voz .ogg — outros arquivos não são enviados.",
  };
}

/**
 * O corpo que sai junto com a mídia: a legenda para imagem e PDF; NADA para o áudio
 * de voz (ver o cabeçalho). Sem mídia, o texto do passo é a mensagem.
 */
export function corpoQueSaiComAMidia(
  body: string,
  midia: { type: TipoDeMidiaDoPasso } | null | undefined,
): string {
  return midia?.type === "audio" ? "" : body;
}
