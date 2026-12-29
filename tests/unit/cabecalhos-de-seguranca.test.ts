import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { cabecalhosDeSeguranca, politicaDeConteudo } from "@/lib/http/cabecalhos-de-seguranca";

describe("cabeçalhos de segurança", () => {
  it("em produção, código só da própria origem e sem eval", () => {
    const csp = politicaDeConteudo(false);
    expect(csp).toContain("script-src 'self' 'unsafe-inline';");
    expect(csp).not.toContain("unsafe-eval");
    for (const regra of ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"]) {
      expect(csp).toContain(regra);
    }
  });

  it("não fixa imagem, estilo nem conexão: mudam por instalação, em runtime", () => {
    expect(politicaDeConteudo(false)).not.toMatch(/default-src|img-src|style-src|connect-src|form-action/);
  });

  it("HSTS sem alcançar os subdomínios de quem hospeda", () => {
    const hsts = cabecalhosDeSeguranca(false).find((c) => c.key === "Strict-Transport-Security");
    expect(hsts?.value).toBe("max-age=31536000");
  });

  it("o next.config põe os dois em toda resposta", () => {
    const config = readFileSync("next.config.ts", "utf8");
    expect(config).toMatch(/source: "\/\(\.\*\)",\s*headers: \[\s*\.\.\.cabecalhosDeSeguranca\(/);
  });
});
