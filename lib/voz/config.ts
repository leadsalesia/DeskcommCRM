/**
 * PC-084 — a chave "Áudio pronto da IA", por organização.
 *
 * Mora em `organizations.settings.audio_pronto`: `{ ligado: boolean }`.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes: o turno não procura fala gravada e manda só
 * o texto.
 *
 * Arquivo puro (sem banco): a tela, a rota e o turno leem daqui.
 */
import { z } from "zod";

export const audioProntoSchema = z.strictObject({
  ligado: z.boolean(),
});

export type ConfigAudioPronto = z.infer<typeof audioProntoSchema>;

export const CONFIG_AUDIO_PRONTO_PADRAO: ConfigAudioPronto = { ligado: false };

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configAudioPronto(settings: unknown): ConfigAudioPronto {
  const lido = audioProntoSchema.safeParse(
    (settings as { audio_pronto?: unknown } | null | undefined)?.audio_pronto,
  );
  return lido.success ? lido.data : CONFIG_AUDIO_PRONTO_PADRAO;
}
