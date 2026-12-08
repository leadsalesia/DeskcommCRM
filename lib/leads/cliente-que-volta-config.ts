/**
 * PC-068 — a chave "cliente que volta não abre card novo", por organização.
 *
 * Mora em `organizations.settings.cliente_que_volta`:
 *   `{ ligado: boolean, motivos_que_voltam_a_entrada: string[] }`.
 *
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA,
 * que é o comportamento de antes: contato sem card aberto que volta a escrever
 * ganha card novo no funil de entrada ("um lead por demanda").
 *
 * Ligada, quem já tem história com a empresa NÃO ganha card novo e a IA não
 * responde a mensagem — a conversa fica no Inbox para a equipe. A regra (quem é
 * "quem volta") mora em `lib/leads/cliente-que-volta.ts`.
 *
 * Arquivo puro (sem banco): a tela de Configurações › Atendimento e a rota de
 * gravação leem daqui.
 */
import { z } from "zod";

/** Teto de motivos na lista — a tela é uma caixa de texto, não um banco. */
export const MAX_MOTIVOS_QUE_VOLTAM = 30;

/** O corpo que a tela grava em `PATCH /api/v1/settings/cliente-que-volta`. */
export const clienteQueVoltaSchema = z.strictObject({
  ligado: z.boolean(),
  /**
   * Motivos de perda que NÃO contam como "já tem história": quem foi perdido
   * por um deles e volta a escrever é demanda nova, e o card nasce no funil de
   * entrada como antes (ex.: "Não respondeu há 72 horas" — a pessoa só sumiu).
   * Comparados sem diferença de maiúsculas, acentos e espaços. Um motivo
   * canônico do banco (ex.: `no_response`) casa tanto pela chave quanto pelo
   * rótulo que a tela mostra ("Sem resposta do cliente").
   */
  motivos_que_voltam_a_entrada: z
    .array(z.string().trim().min(1).max(200))
    .max(MAX_MOTIVOS_QUE_VOLTAM),
});

export type ConfigClienteQueVolta = z.infer<typeof clienteQueVoltaSchema>;

export const CONFIG_CLIENTE_QUE_VOLTA_PADRAO: ConfigClienteQueVolta = {
  ligado: false,
  motivos_que_voltam_a_entrada: [],
};

/** Lê a chave do `settings` da organização. Nunca lança; inválido = desligada. */
export function configClienteQueVolta(settings: unknown): ConfigClienteQueVolta {
  const bruto = (settings as { cliente_que_volta?: unknown } | null | undefined)?.cliente_que_volta;
  const lido = clienteQueVoltaSchema.safeParse(bruto);
  if (!lido.success) return CONFIG_CLIENTE_QUE_VOLTA_PADRAO;
  return lido.data;
}

/** A forma comparável de um motivo: sem acento, minúsculo, espaços simples. */
export function normalizarMotivo(motivo: string): string {
  return motivo
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("pt-BR")
    .replace(/\s+/g, " ")
    .trim();
}
