/**
 * Os cabeçalhos de segurança que `next.config.ts` põe em toda resposta.
 *
 * ── A política de conteúdo (CSP) ─────────────────────────────────────────────
 * Diz de onde a página pode carregar CÓDIGO. Imagem, estilo e conexão ficam de
 * fora de propósito: logo, foto de contato e o endereço do Supabase mudam por
 * instalação, em runtime, e esta configuração é do build.
 *
 * `'unsafe-inline'` em `script-src`: o layout raiz escreve dois scripts no HTML
 * (configuração pública e tema) e o Next escreve os dele. O que a regra barra é
 * script vindo de OUTRO endereço. `form-action` não entra porque o login com
 * Google sai de um formulário que termina em outro domínio.
 *
 * ── HSTS ─────────────────────────────────────────────────────────────────────
 * O navegador só obedece a este cabeçalho quando ele chega por HTTPS, então a
 * instalação aberta por IP em HTTP não muda. Sem `includeSubDomains` nem
 * `preload`: os outros subdomínios não são nossos. Uma semana, e não um ano: com
 * o certificado vencido o navegador não deixa passar, e nenhuma versão desfaz isso.
 *
 * ── As páginas que trazem a própria política ─────────────────────────────────
 * O Next aplica os cabeçalhos de `next.config` antes dos da rota e descarta o que
 * já existe. As páginas-ponte (`lib/auth/ponte-de-volta.ts`) têm uma política mais
 * fechada que esta, então ficam fora do caminho da nossa.
 */
export function politicaDeConteudo(desenvolvimento: boolean): string {
  return [
    // O React de desenvolvimento usa `eval` para montar o rastro de erro.
    `script-src 'self' 'unsafe-inline'${desenvolvimento ? " 'unsafe-eval'" : ""}`,
    // `blob:`: o gravador de erro do Sentry comprime num worker criado na hora.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Todo caminho, menos as páginas-ponte. */
export const CAMINHOS_COM_A_POLITICA = "/((?!auth/callback|auth/social-return|cobranca/volta).*)";

export const HSTS = { key: "Strict-Transport-Security", value: "max-age=604800" };
