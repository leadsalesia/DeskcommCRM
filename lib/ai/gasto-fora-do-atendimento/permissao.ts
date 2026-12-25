/**
 * PC-104 — quem gasta IA fora do atendimento com a chave ligada: o administrador
 * da INSTALAÇÃO com escrita (`full`).
 *
 * Diferente de `ehAdminDaInstalacao` (ajuste pela conversa), aceita quem está em
 * ACOMPANHAMENTO com acesso total: é a mesma pessoa, a que paga o crédito, e é
 * por esse caminho que ela entra na empresa de um cliente. Acompanhamento
 * somente leitura não gasta. LIGAR e DESLIGAR a chave segue a regra mais
 * estreita, `ehAdminDaInstalacao`: fora de acompanhamento, como as chaves
 * vizinhas da mesma tela.
 */
import { escreveComoPlatformAdmin, type AuthUser } from "@/lib/auth/types";

type Quem = Pick<AuthUser, "is_platform_admin" | "platform_admin_scope" | "support">;

export function podeGastarForaDoAtendimento(user: Quem): boolean {
  if (!escreveComoPlatformAdmin(user)) return false;
  return !user.support || (user.support.status === "active" && user.support.access_mode === "full");
}
