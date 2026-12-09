/**
 * PC-069 — quem pode ajustar a IA pela conversa.
 *
 * O ajuste muda a fala da IA com o cliente já na resposta seguinte, sem passar
 * por rascunho nem publicação. Por isso a porta é estreita:
 *
 *   - chave da empresa desligada → ninguém;
 *   - ligada → o administrador da INSTALAÇÃO com escrita (`scope = full`), fora
 *     de um acompanhamento de suporte;
 *   - ligada + `admin_do_escritorio` → também o administrador da EMPRESA.
 *
 * Gerente e atendente nunca. Puro: a rota chama com o usuário já autenticado e
 * a tela chama com o que o `AuthProvider` entrega — a mesma resposta nos dois.
 */
import { escreveComoPlatformAdmin, type AuthUser, type Role } from "@/lib/auth/types";

import type { ConfigAjustePelaConversa } from "./config";

type Quem = Pick<AuthUser, "is_platform_admin" | "platform_admin_scope" | "support">;

/** É administrador da instalação, com escrita, e não está em suporte? */
export function ehAdminDaInstalacao(user: Quem): boolean {
  return escreveComoPlatformAdmin(user) && !user.support;
}

export function podeAjustarAIA(
  user: Quem,
  papel: Role | null | undefined,
  config: ConfigAjustePelaConversa,
): boolean {
  if (!config.ligado) return false;
  if (ehAdminDaInstalacao(user)) return true;
  // Em suporte o papel vem do acompanhamento, não da pessoa: nunca ajusta.
  if (user.support) return false;
  return config.admin_do_escritorio && papel === "admin";
}
