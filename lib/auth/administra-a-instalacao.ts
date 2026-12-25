/**
 * Quem age como administrador da INSTALAÇÃO com escrita (`scope = full`).
 *
 * Aceita quem está em ACOMPANHAMENTO com acesso total: é a mesma pessoa, e é
 * por esse caminho que ela entra na empresa de um cliente. Acompanhamento
 * somente leitura, vencido ou encerrado responde não. Puro: rota e tela dão a
 * mesma resposta.
 */
import { escreveComoPlatformAdmin, type AuthUser } from "@/lib/auth/types";

export function administraAInstalacao(
  user: Pick<AuthUser, "is_platform_admin" | "platform_admin_scope" | "support">,
): boolean {
  if (!escreveComoPlatformAdmin(user)) return false;
  return !user.support || (user.support.status === "active" && user.support.access_mode === "full");
}
