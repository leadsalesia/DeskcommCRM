/**
 * PC-087 · a regra pura do caminho de `crm_executar_acao` (sem `env`, para o
 * gerador do catálogo e os testes importarem sem variável de ambiente).
 */
export const METODOS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Metodo = (typeof METODOS)[number];

/** Superfícies que o conector nunca alcança, mesmo com o módulo ligado. */
const PREFIXOS_RECUSADOS = [
  "/api/v1/admin",
  "/api/v1/auth",
  "/api/v1/cron",
  "/api/v1/system",
  "/api/v1/mcp",
  "/api/v1/settings/api-tokens",
] as const;

/**
 * `null` = o caminho pode ser chamado. Texto = o motivo da recusa. Confere o
 * caminho JÁ normalizado pela URL (`%2e%2e`, barras duplas e afins viram o que
 * o roteador vai ver), e por segmento: `/api/v1/administrador` não é `/admin`.
 */
export function motivoDaRecusa(caminho: string): string | null {
  if (typeof caminho !== "string" || !caminho.startsWith("/")) return "O caminho precisa começar com /api/v1/.";
  if (caminho.includes("..") || caminho.includes("\\") || caminho.includes("//")) {
    return "Caminho inválido.";
  }
  let pathname: string;
  try {
    pathname = new URL(caminho, "http://interno").pathname;
  } catch {
    return "Caminho inválido.";
  }
  const decodificado = (() => {
    try {
      return decodeURIComponent(pathname);
    } catch {
      return null;
    }
  })();
  if (decodificado === null || decodificado.includes("..") || decodificado.includes("//")) return "Caminho inválido.";
  if (!pathname.startsWith("/api/v1/")) return "Só rotas /api/v1/ do CRM.";
  for (const prefixo of PREFIXOS_RECUSADOS) {
    if (pathname === prefixo || pathname.startsWith(`${prefixo}/`)) {
      return `A rota ${prefixo} é de plataforma ou sistema e não passa pelo conector.`;
    }
  }
  return null;
}
