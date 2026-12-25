/**
 * PC-105 — o que cabe numa chave de API criada pelo ESCRITÓRIO.
 *
 * Decisão do dono (25/12/2026): nenhum usuário de escritório cria chave com
 * acesso amplo. A chave dele lê e trabalha como ATENDENTE (sem `role:`, o papel
 * do token é `agent` — `lib/mcp/auth.ts`, `scopesRole`), e vence. Não alcança a
 * configuração da IA, as ferramentas de gerente, o envio em nome de outra pessoa
 * nem o log de auditoria.
 *
 * Quem administra a INSTALAÇÃO cria sem este limite. O banco cobra a mesma regra
 * (`fn_api_tokens_limite_do_escritorio`, migration 9066): a tabela aceita escrita
 * do admin da empresa pela sessão, e a rota não é o único caminho até ela. A
 * lista e o prazo daqui TÊM de bater com os de lá
 * (`tests/unit/chave-do-escritorio-tem-limite.test.ts`).
 *
 * É lista FECHADA: escopo novo nasce fora do alcance do escritório. As chaves que
 * já existem não mudam — o limite vale na criação.
 */
export const ESCOPOS_DO_ESCRITORIO = [
  "mcp:read",
  "mcp:write",
  "contacts:read",
  "contacts:write",
  "leads:read",
  "leads:write",
  "messages:read",
  "messages:write",
] as const;

/** Toda chave do escritório vence, e em no máximo este prazo. */
export const MAX_DIAS_DA_CHAVE_DO_ESCRITORIO = 90;

export function escoposForaDoLimite(escopos: readonly string[]): string[] {
  const cabem: readonly string[] = ESCOPOS_DO_ESCRITORIO;
  return escopos.filter((e) => !cabem.includes(e));
}
