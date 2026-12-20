/**
 * PC-090 — a legenda que fica só no CRM.
 *
 * Quando o áudio pronto sai no lugar do texto (`so_audio`), a mensagem de áudio
 * guarda o texto da fala em `messages.body`: é o que a equipe lê na conversa e
 * o que a IA vê no próprio histórico. Esse texto NÃO pode ir ao lead: nota de
 * voz não tem legenda no WhatsApp, e há canais que mandariam o texto junto.
 *
 * Arquivo puro: o handler de envio e o turno leem daqui.
 */

/** A marca em `messages.metadata` que o turno grava e o envio respeita. */
export const LEGENDA_SO_NO_CRM = "legenda_so_no_crm";

/** A legenda desta mídia vai ao canal? Só a nota de voz marcada fica de fora. */
export function legendaVaiAoCanal(
  tipo: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return !(tipo === "audio" && metadata?.[LEGENDA_SO_NO_CRM] === true);
}

/**
 * O texto que o canal recebeu desta mensagem nossa. A nota de voz marcada
 * guarda a fala no corpo, mas o lead não recebeu texto nenhum: para o canal,
 * ela é mídia sem legenda (o eco dela volta sem texto).
 */
export function textoQueFoiAoCanal(m: {
  type?: string | null;
  body: string | null;
  metadata?: Record<string, unknown> | null;
}): string | null {
  return legendaVaiAoCanal(m.type, m.metadata) ? m.body : null;
}
