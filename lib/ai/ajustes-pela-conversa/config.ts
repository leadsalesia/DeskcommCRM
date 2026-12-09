/**
 * PC-069 — a chave "ajustar a IA pela conversa", por organização.
 *
 * Mora em `organizations.settings.ajuste_pela_conversa`:
 *   `{ ligado: boolean, admin_do_escritorio: boolean }`.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes: a mensagem da IA não tem a ação "Ajustar a
 * IA", as rotas recusam e o turno não lê ajuste nenhum (o prompt montado é o
 * mesmo de antes, byte a byte).
 *
 * `admin_do_escritorio` decide QUEM ajusta com a chave ligada: desligado (o
 * padrão), só o administrador da instalação; ligado, também o administrador da
 * empresa. A regra de quem pode mora em `./permissao.ts`.
 *
 * Arquivo puro (sem banco): a tela, as rotas e o turno do agente leem daqui —
 * um parser só, para a tela e o motor nunca discordarem sobre "está ligada".
 */
import { z } from "zod";

/** O corpo que a tela grava em `PATCH /api/v1/settings/ajuste-pela-conversa`. */
export const ajustePelaConversaSchema = z.strictObject({
  ligado: z.boolean(),
  admin_do_escritorio: z.boolean().default(false),
});

export type ConfigAjustePelaConversa = z.infer<typeof ajustePelaConversaSchema>;

export const CONFIG_AJUSTE_PELA_CONVERSA_PADRAO: ConfigAjustePelaConversa = {
  ligado: false,
  admin_do_escritorio: false,
};

/** Lê a chave já extraída do `settings`. Nunca lança; inválido = desligada. */
export function lerChaveDoAjustePelaConversa(bruto: unknown): ConfigAjustePelaConversa {
  const lido = ajustePelaConversaSchema.safeParse(bruto);
  if (!lido.success) return CONFIG_AJUSTE_PELA_CONVERSA_PADRAO;
  return lido.data;
}

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configAjustePelaConversa(settings: unknown): ConfigAjustePelaConversa {
  return lerChaveDoAjustePelaConversa(
    (settings as { ajuste_pela_conversa?: unknown } | null | undefined)?.ajuste_pela_conversa,
  );
}
