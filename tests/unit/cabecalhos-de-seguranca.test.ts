import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CAMINHOS_COM_A_POLITICA, HSTS, politicaDeConteudo } from "@/lib/http/cabecalhos-de-seguranca";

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

  it("HSTS curto e sem alcançar os subdomínios de quem hospeda", () => {
    expect(HSTS.value).toBe("max-age=604800");
  });

  it("vale em todo caminho, menos nas páginas que trazem a própria política", () => {
    const vale = new RegExp(`^${CAMINHOS_COM_A_POLITICA}$`);
    for (const c of ["/", "/login", "/app/inbox", "/admin/marca", "/api/v1/health"]) expect(c).toMatch(vale);

    // Quem monta resposta com `respostaDaPonte`: rota nova da ponte entra na exceção.
    const rotas = execFileSync("git", ["grep", "-l", "ponte-de-volta", "--", "app/**/route.ts"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((f) => f.replace(/^app/, "").replace(/\/route\.ts$/, "").replace(/\/\([^)]+\)/g, ""));
    expect(rotas.length).toBeGreaterThan(0);
    for (const c of rotas) expect(c).not.toMatch(vale);
  });

  it("o next.config usa os dois", () => {
    const config = readFileSync("next.config.ts", "utf8");
    expect(config).toMatch(/source: CAMINHOS_COM_A_POLITICA,\s*headers: \[\s*\{\s*key: "Content-Security-Policy"/);
    expect(config).toMatch(/source: "\/\(\.\*\)",\s*headers: \[\s*HSTS,/);
  });
});
