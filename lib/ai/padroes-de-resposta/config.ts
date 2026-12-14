/**
 * PC-073 — a chave "Responder padrões pelo modelo menor", por organização.
 *
 * Mora em `organizations.settings.padroes_no_modelo_menor`: `{ ligado: boolean }`.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes: o turno não lê padrão nenhum, não chama a
 * leitura da situação e responde tudo pelo modelo do agente — as chamadas do
 * turno são as mesmas de hoje, na mesma ordem.
 *
 * Arquivo puro (sem banco): a tela, as rotas e o turno do agente leem daqui —
 * um parser só, para a tela e o motor nunca discordarem sobre "está ligada".
 */
import { z } from "zod";

/** O corpo que a tela grava em `PATCH /api/v1/settings/padroes-de-resposta`. */
export const padroesNoModeloMenorSchema = z.strictObject({
  ligado: z.boolean(),
});

export type ConfigPadroesNoModeloMenor = z.infer<typeof padroesNoModeloMenorSchema>;

export const CONFIG_PADROES_PADRAO: ConfigPadroesNoModeloMenor = { ligado: false };

/** Lê a chave já extraída do `settings`. Nunca lança; inválido = desligada. */
export function lerChaveDosPadroes(bruto: unknown): ConfigPadroesNoModeloMenor {
  const lido = padroesNoModeloMenorSchema.safeParse(bruto);
  if (!lido.success) return CONFIG_PADROES_PADRAO;
  return lido.data;
}

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configPadroesNoModeloMenor(settings: unknown): ConfigPadroesNoModeloMenor {
  return lerChaveDosPadroes(
    (settings as { padroes_no_modelo_menor?: unknown } | null | undefined)?.padroes_no_modelo_menor,
  );
}
