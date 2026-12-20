/**
 * PC-084 — a chave "Áudio pronto da IA", por organização.
 *
 * Mora em `organizations.settings.audio_pronto`:
 * `{ ligado: boolean, sem_nome?: boolean, so_audio?: boolean }`.
 *
 * `sem_nome` (PC-089): quando a bolha traz o nome do lead e esse nome não está
 * gravado, sai a fala gravada SEM o nome ("Prazer em falar com você! …"), e o
 * texto segue com o nome. Ausente = desligado.
 *
 * `so_audio` (PC-090): achada a fala gravada, a nota de voz sai NO LUGAR do
 * texto (a bolha vira o áudio). O texto fica gravado na mensagem, à vista da
 * equipe no CRM e no histórico da IA, mas não vai ao lead. Falha do áudio =
 * sai o texto. Ausente = desligado: áudio antes, texto depois (PC-084).
 *
 * `abertura` (PC-091): no PRIMEIRO contato de um lead novo (nada do escritório
 * para ele antes), o texto da 1ª bolha da IA é trocado pela frase da abertura
 * da hora do dia (manhã, tarde, noite), a que tem fala gravada. Com `so_audio`,
 * o lead recebe só a nota de voz dela. Ausente ou `ligada: false` = como antes.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes: o turno não procura fala gravada e manda só
 * o texto.
 *
 * Arquivo puro (sem banco): a tela, a rota e o turno leem daqui.
 */
import { z } from "zod";

/** Teto de uma frase da abertura: o mesmo de qualquer fala gravada. */
const fraseDaAbertura = z.string().trim().min(1).max(600);

export const aberturaSchema = z.strictObject({
  ligada: z.boolean(),
  manha: fraseDaAbertura,
  tarde: fraseDaAbertura,
  noite: fraseDaAbertura,
});

export type AberturaEmAudio = z.infer<typeof aberturaSchema>;

export const audioProntoSchema = z.strictObject({
  ligado: z.boolean(),
  sem_nome: z.boolean().optional(),
  so_audio: z.boolean().optional(),
  abertura: aberturaSchema.optional(),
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
