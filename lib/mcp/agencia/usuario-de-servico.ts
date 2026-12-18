/**
 * PC-087 · ajuste C da revisão: o usuário "Agência · Claude" é platform admin
 * `full` SEM verificação em duas etapas. Ninguém pode entrar com ele pela tela.
 *
 *   1. O e-mail dele é obrigatoriamente do domínio `.invalid` (RFC 2606): não
 *      existe caixa de entrada, então link de troca de senha ou de entrada não
 *      chega a ninguém. `executarAcao` recusa usuário fora deste domínio.
 *   2. O `proxy.ts` recusa QUALQUER requisição desse usuário que não traga o
 *      cabeçalho interno com o selo, que só `executarAcao` põe — e só no fetch
 *      para 127.0.0.1, que não sai do servidor. Sessão roubada sem o selo = 401.
 *
 * O selo é o SHA-256 de `IMPERSONATE_COOKIE_SECRET` com um rótulo próprio (sem
 * segredo configurado não há selo válido: falha fechada). Usa só Web Crypto,
 * porque o `proxy.ts` roda no Edge.
 */
export const DOMINIO_DO_USUARIO_DE_SERVICO = "@agencia-claude.invalid";
export const CABECALHO_DO_SELO = "x-agencia-claude-selo";

export function ehUsuarioDeServico(email: string | null | undefined): boolean {
  return typeof email === "string" && email.trim().toLowerCase().endsWith(DOMINIO_DO_USUARIO_DE_SERVICO);
}

export async function seloInterno(segredo: string): Promise<string | null> {
  if (!segredo || segredo.length < 32) return null;
  const dados = new TextEncoder().encode(`pc-087:agencia-claude:${segredo}`);
  const hash = await crypto.subtle.digest("SHA-256", dados);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Comparação em tempo constante para dois textos hex do mesmo tamanho. */
function iguais(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diferenca = 0;
  for (let i = 0; i < a.length; i++) diferenca |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diferenca === 0;
}

/** `true` = a requisição desse usuário pode seguir (só com o selo certo). */
export async function seloConfere(recebido: string | null, segredo: string): Promise<boolean> {
  const esperado = await seloInterno(segredo);
  if (!esperado || !recebido) return false;
  return iguais(recebido, esperado);
}
