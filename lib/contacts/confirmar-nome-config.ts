/**
 * PC-113 — a chave "confirmar o nome que já está no contato", por organização.
 *
 * Mora em `organizations.settings.confirmar_nome_do_contato` (`{ ligado: boolean }`).
 * Ausente, inválida ou qualquer coisa que não seja `ligado: true` = DESLIGADA: o
 * que a IA lê do contato fica byte a byte como antes.
 *
 * Ligada, a IA recebe junto do contato o campo `nome_para_confirmar`: o primeiro
 * nome, quando o nome do perfil é nome de gente, ou `null`, quando não é. Quem
 * decide é `lib/contacts/nome-de-gente.ts`. A chave só ENTREGA o dado; quem
 * troca a pergunta "Como posso te chamar?" por "Posso te chamar de Aline?" é o
 * prompt do agente.
 *
 * Arquivo puro: a tela de Configurações › Atendimento lê daqui.
 */
import { z } from "zod";

/** O corpo que a tela grava em `PATCH /api/v1/settings/confirmar-nome-do-contato`. */
export const confirmarNomeSchema = z.strictObject({ ligado: z.boolean() });

export type ConfigConfirmarNome = z.infer<typeof confirmarNomeSchema>;

/** Lê a chave do `settings` da organização. Nunca lança. */
export function confirmarNomeDoContato(settings: unknown): boolean {
  const chave = (settings as { confirmar_nome_do_contato?: unknown } | null | undefined)
    ?.confirmar_nome_do_contato;
  return (chave as { ligado?: unknown } | null | undefined)?.ligado === true;
}
