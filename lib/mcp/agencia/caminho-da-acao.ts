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
  // Revisão do PC-087: entradas de máquina (token próprio) e callbacks de integração.
  "/api/v1/webhooks",
  "/api/v1/integrations",
  // Revisão do PC-087: cancelar ou trocar a assinatura da empresa não passa pelo conector.
  "/api/v1/cobranca",
  "/api/v1/tenants",
] as const;

/**
 * `null` = o caminho pode ser chamado. Texto = o motivo da recusa. Confere o
 * caminho JÁ normalizado pela URL (`%2e%2e`, barras duplas e afins viram o que
 * o roteador vai ver), e por segmento: `/api/v1/administrador` não é `/admin`.
 */
export function motivoDaRecusa(caminho: string): string | null {
  if (typeof caminho !== "string" || !caminho.startsWith("/")) return "O caminho precisa começar com /api/v1/.";
  const [rota] = caminho.split("?");
  // Revisão do PC-087 (ajuste A): na ROTA não entra `%` (o roteador decodifica
  // `%61dmin` em `admin` depois deste filtro), nem maiúscula, barra invertida,
  // `..` ou barra dupla. A query pode ter de tudo — ela não escolhe a rota.
  if (!rota || /[%\\A-Z]/.test(rota) || rota.includes("..") || rota.includes("//") || rota.includes("#")) {
    return "Caminho inválido: use o caminho da rota sem codificação, em minúsculas, como em crm_listar_acoes.";
  }
  if (!rota.startsWith("/api/v1/")) return "Só rotas /api/v1/ do CRM.";
  for (const prefixo of PREFIXOS_RECUSADOS) {
    if (rota === prefixo || rota.startsWith(`${prefixo}/`)) {
      return `A rota ${prefixo} é de plataforma, sistema ou cobrança e não passa pelo conector.`;
    }
  }
  return null;
}
