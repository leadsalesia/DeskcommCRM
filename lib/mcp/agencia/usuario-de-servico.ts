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
import { NOME_DO_COOKIE_DE_SESSAO } from "@/lib/supabase/nome-do-cookie-de-sessao";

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

/**
 * Revisão do PC-087 (2ª volta): o e-mail que o cookie de sessão DIZ ter, lido
 * sem rede e sem validar a assinatura — serve só para decidir se o selo é
 * exigido ANTES das rotas públicas do proxy. Cookie forjado que diga ser o
 * usuário de serviço só consegue um 401 para si mesmo. Formato do
 * `@supabase/ssr`: `base64-<base64url(JSON da sessão)>`, às vezes em pedaços
 * `nome.0`, `nome.1`…
 */
export function emailDoCookieDeSessao(
  cookies: ReadonlyArray<{ name: string; value: string }>,
  nome = NOME_DO_COOKIE_DE_SESSAO,
): string | null {
  try {
    const inteiro = cookies.find((c) => c.name === nome)?.value;
    const pedacos = cookies
      .filter((c) => c.name.startsWith(`${nome}.`) && /^\d+$/.test(c.name.slice(nome.length + 1)))
      .sort((a, b) => Number(a.name.slice(nome.length + 1)) - Number(b.name.slice(nome.length + 1)))
      .map((c) => c.value)
      .join("");
    let bruto = inteiro ?? pedacos;
    if (!bruto) return null;
    if (bruto.startsWith("base64-")) bruto = decodificarBase64Url(bruto.slice("base64-".length));
    const sessao = JSON.parse(bruto) as { access_token?: unknown; user?: { email?: unknown } };
    if (typeof sessao.user?.email === "string") return sessao.user.email;
    if (typeof sessao.access_token !== "string") return null;
    const carga = JSON.parse(decodificarBase64Url(sessao.access_token.split(".")[1] ?? "")) as { email?: unknown };
    return typeof carga.email === "string" ? carga.email : null;
  } catch {
    return null;
  }
}

function decodificarBase64Url(texto: string): string {
  const base64 = texto.replace(/-/g, "+").replace(/_/g, "/");
  const completo = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binario = atob(completo);
  return new TextDecoder().decode(Uint8Array.from(binario, (c) => c.charCodeAt(0)));
}
