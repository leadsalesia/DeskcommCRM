/**
 * PC-107 — a chave "assistente interno", por organização.
 *
 * Mora em `organizations.settings.assistente_interno` (`{ ligado: boolean }`) e
 * nasce DESLIGADA. Só o administrador da INSTALAÇÃO liga: é a IA dele que o
 * assistente usa. Puro: tela, rota e menu leem daqui.
 */
import { z } from "zod";

export const assistenteInternoSchema = z.strictObject({ ligado: z.boolean() });
export type ConfigDoAssistente = z.infer<typeof assistenteInternoSchema>;

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligado. */
export function configDoAssistente(settings: unknown): ConfigDoAssistente {
  const lido = assistenteInternoSchema.safeParse(
    (settings as { assistente_interno?: unknown } | null | undefined)?.assistente_interno,
  );
  return lido.success ? lido.data : { ligado: false };
}

/** Tokens por mês para a empresa cujo plano não tem franquia em tokens. */
export const TOKENS_SEM_FRANQUIA = 10_000_000;
/** Quanto um pedido gasta, em média, para a tela falar em "pedidos". Estimativa, não medida. */
export const TOKENS_POR_PEDIDO = 60_000;
/** Contra abuso: dúvida não desconta da fatia, mas tem teto por dia e por empresa. */
export const TURNOS_POR_DIA = 120;
/** E teto por mês, em tokens: o tamanho da fatia dos pedidos, ou este mínimo. */
export const TOKENS_DE_DUVIDA_MIN = 5_000_000;
/** Mensagem automática que nasceria para mais gente que isto de uma vez é disparo em massa: vai para o time. */
export const PESSOAS_DE_UMA_VEZ = 50;
/** O texto da conversa some do banco neste prazo (`fn_expurgar_conversa_do_assistente`). */
export const DIAS_DE_CONVERSA = 15;
/** "Fazendo…" além disto é um processo que caiu no meio. */
export const PRESO_MIN = 5;
export const TURNOS_POR_MINUTO = 12;
/** A prévia vale um dia: depois disso o CRM já mudou e a pessoa pede de novo. */
export const VALIDADE_DO_PEDIDO_H = 24;
