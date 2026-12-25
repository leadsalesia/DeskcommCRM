/**
 * Migration 9054 — na tela Uso de IA de uma empresa em plano de tokens, o
 * cartão de orçamento (em dinheiro) dá lugar à conta de tokens do ciclo. A
 * conta nunca mostra reais, dólar nem custo (decisão do dono em 16/12/2026).
 */
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { TokensDoCicloCard } from "@/components/ai/TokensDoCiclo";

afterEach(cleanup);

const CICLO = {
  franquia: 228_000_000,
  usados: 160_882_411,
  credito: 0,
  restantes: 67_117_589, excedente: 0, para_no_limite: true,
  ciclo_desde: "2026-12-04T03:00:00+00:00",
};

describe("Uso de IA em tokens", () => {
  it("⭐ mostra franquia, usados e restantes em tokens, sem dinheiro", () => {
    const { container } = render(<TokensDoCicloCard ciclo={CICLO} idioma="pt-BR" fuso="America/Sao_Paulo" />);
    const texto = container.textContent ?? "";
    expect(screen.getByTestId("uso-tokens-restantes").textContent).toBe("67.117.589 tokens");
    expect(screen.getByTestId("uso-tokens-usados").textContent).toBe("160.882.411 tokens (71%)");
    expect(texto).toContain("228.000.000 tokens");
    expect(texto).toContain("04/12/2026");
    expect(texto).not.toMatch(/R\$|US\$|\$|reais|d[oó]lar|custo/i);
    expect(texto).not.toContain("Crédito comprado");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/app/settings/billing");
  });

  it("com crédito comprado, ele entra na conta; esgotado, a barra cheia", () => {
    render(<TokensDoCicloCard ciclo={{ ...CICLO, usados: 330_000_000, credito: 100_000_000, restantes: 0 }} idioma="pt-BR" fuso={null} />);
    expect(screen.getByText("Crédito comprado")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
    expect(screen.getByTestId("uso-tokens-restantes").textContent).toBe("0 tokens");
  });

  it("9067: plano que não para diz que a IA continua e mostra o que passou, sem barra de erro", () => {
    const { container } = render(
      <TokensDoCicloCard ciclo={{ ...CICLO, usados: 240_000_000, restantes: 0, excedente: 12_000_000, para_no_limite: false }} idioma="pt-BR" fuso={null} />,
    );
    expect(screen.getByTestId("uso-tokens-excedente").textContent).toBe("12.000.000 tokens");
    expect(container.textContent).toContain("A IA continua atendendo");
    expect(container.textContent).not.toContain("vão para a equipe");
    expect(container.querySelector(".bg-destructive")).toBeNull();
  });

  it("a página troca o cartão de orçamento pela conta de tokens, sem exceção para o admin da plataforma", () => {
    const pagina = readFileSync("app/app/ai/usage/page.tsx", "utf8");
    expect(pagina).toContain("<TokensDoCicloCard");
    expect(pagina).toMatch(/soTokens\s*\?[\s\S]*TokensDoCicloCard[\s\S]*:\s*budget && <BudgetCard/);
    // O orçamento (em dinheiro) nem é lido quando o plano é em tokens.
    expect(pagina).toContain("soTokens ? null : await getBudgetStatus");
    expect(pagina).not.toContain("is_platform_admin");
  });
});
