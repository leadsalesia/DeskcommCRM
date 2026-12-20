/**
 * A chave "não transcrever o áudio da equipe", por organização.
 *
 * Mora em `organizations.settings.audio_da_equipe` (`{ nao_transcrever: boolean }`).
 * Ausente, inválida ou qualquer coisa que não seja `nao_transcrever: true` =
 * DESLIGADA, que é o comportamento de antes: todo áudio que chega ao Storage
 * vira texto, inclusive o que a equipe manda ao cliente pelo celular do número.
 *
 * Alcance: só o áudio que o canal devolve ao CRM como mensagem de SAÍDA (o eco
 * do que a equipe mandou pelo celular do número, em qualquer canal que faça esse
 * eco). Quando o atendimento roda numa ferramenta externa, o CRM só recebe o que
 * o cliente escreve, então lá a chave não tem o que economizar.
 *
 * Ligada, o `media-derive-worker` pula a transcrição do áudio que SAIU do
 * escritório (`direction = 'outbound'`) e marca `skipped`. O arquivo fica no
 * Storage e toca na conversa como antes; o que deixa de existir é o texto. No
 * histórico do agente a mensagem aparece como `[audio]` — a IA sabe que a
 * equipe mandou um áudio, não sabe o que foi dito.
 *
 * Medido em 19/12/2026 (30 dias, só leitura): de ~8,5 mil transcrições, ~4,7
 * mil eram áudio da equipe. É a maior parte da conta de transcrição.
 *
 * Arquivo puro (sem `node:*`): a tela de Configurações › Atendimento lê daqui.
 */
import { z } from "zod";

/** O corpo que a tela grava em `PATCH /api/v1/settings/audio-da-equipe`. */
export const audioDaEquipeSchema = z.strictObject({ nao_transcrever: z.boolean() });

export type ConfigAudioDaEquipe = z.infer<typeof audioDaEquipeSchema>;

/** Lê a chave do `settings` da organização. Nunca lança. */
export function naoTranscreverAudioDaEquipe(settings: unknown): boolean {
  const chave = (settings as { audio_da_equipe?: unknown } | null | undefined)?.audio_da_equipe;
  return (chave as { nao_transcrever?: unknown } | null | undefined)?.nao_transcrever === true;
}

/**
 * O áudio é da EQUIPE (saiu do escritório para o cliente)?
 *
 * Só a direção decide. `sent_via` não serve sozinho: o ingest grava
 * `external_device` tanto para o áudio que o cliente manda quanto para o que o
 * atendente manda do celular — o que separa os dois é a direção. Entrada nunca
 * é da equipe, então a chave não alcança o áudio do cliente em hipótese nenhuma.
 */
export function ehAudioDaEquipe(msg: { type: string; direction: string | null }): boolean {
  return msg.type === "audio" && msg.direction === "outbound";
}
