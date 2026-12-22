/**
 * A CONVERSA PARADA FECHA SOZINHA (PC-097) — a chave por organização.
 *
 * Mora em `organizations.settings.conversa_parada` (`{ ligado, dias }`) e nasce
 * DESLIGADA: ausente ou inválida, nada fecha sozinho, como antes. Quem escolhe
 * QUAIS conversas podem fechar é o banco (`fn_conversas_paradas`, migration 9061);
 * quem roda é o cron `fechar-conversas-paradas`.
 *
 * Arquivo puro (sem banco): a tela, a rota de gravação e o cron leem daqui.
 */
import { z } from "zod";

/** 20 dias: a escolha do João (21/12/2026). */
export const DIAS_PADRAO = 20;
/**
 * O piso de 7 dias não é gosto: abaixo disso a conversa fecharia no meio de um
 * atendimento normal (feriado, cliente que pediu para falar na semana que vem).
 */
export const DIAS_MINIMO = 7;
export const DIAS_MAXIMO = 365;

export const conversaParadaSchema = z.strictObject({
  ligado: z.boolean(),
  dias: z.number().int().min(DIAS_MINIMO).max(DIAS_MAXIMO),
});
export type ConfigConversaParada = z.infer<typeof conversaParadaSchema>;

/** Lê a chave do `settings` da organização. Nunca lança; inválida = desligada. */
export function configConversaParada(settings: unknown): ConfigConversaParada {
  const bruto = (settings as { conversa_parada?: unknown } | null | undefined)?.conversa_parada;
  const lido = conversaParadaSchema.safeParse(bruto);
  return lido.success ? lido.data : { ligado: false, dias: DIAS_PADRAO };
}
