/**
 * O nome do cookie de sessão do Supabase, para quem precisa MONTAR ou LER esse
 * cookie fora do cliente SSR (PC-087: `crm_executar_acao` e a guarda do
 * usuário de serviço no `proxy.ts`). Tem de casar com `lib/supabase/server.ts`,
 * `lib/supabase/browser.ts` e o `COOKIE_NAME` do `proxy.ts`. Sem import de
 * servidor: o `proxy.ts` (Edge) também usa.
 */
export const NOME_DO_COOKIE_DE_SESSAO = "sb-deskcomm-auth";
