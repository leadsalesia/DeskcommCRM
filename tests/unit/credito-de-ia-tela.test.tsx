/**
 * PC-051 — o bloco "Crédito de IA extra" em Plano e cobrança, como a empresa o vê.
 *
 * Sem pacote (ou sem a oferta) e sem histórico, a tela fica como antes: o bloco
 * não aparece. Com a oferta, o uso do plano e o crédito restante aparecem em
 * PORCENTAGEM — nunca dólar nem o custo da IA convertido em reais.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/api/client", () => ({ apiClient: { post: vi.fn() } }));

import { CreditoDeIa } from "@/components/cobranca/CreditoDeIa";
import type { ExtratoDeCredito } from "@/lib/cobranca/credito-ia";

afterEach(cleanup);

const BASE: ExtratoDeCredito = {
  motivoSemOferta: null,
  pacotes: [{ id: "p1", nome: "Pacote 100", preco_cents: 10000, tokens: null }],
  mes: { uso_do_plano_pct: 73, credito_restante_pct: null },
  tokens: null,
  pendentes: [],
  historico: [],
};

describe("Crédito de IA extra na tela da empresa", () => {
  it("⭐ sem pacote e sem histórico: o bloco não aparece (como antes)", () => {
    for (const motivo of ["sem_pacote", "plano_sem_oferta", "assinatura_nao_ativa"] as const) {
      const { container } = render(<CreditoDeIa extrato={{ ...BASE, motivoSemOferta: motivo, pacotes: [] }} fuso={null} />);
      expect(container.innerHTML, motivo).toBe("");
      cleanup();
    }
  });

  it("⭐ com a oferta: uso em %, sem dólar e sem valor do incluído no plano", () => {
    render(<CreditoDeIa extrato={{ ...BASE, mes: { uso_do_plano_pct: 100, credito_restante_pct: 40 } }} fuso={null} />);
    expect(screen.getByTestId("uso-do-plano").textContent).toBe("100%");
    expect(screen.getByTestId("saldo-de-credito").textContent).toBe("40%");
    const texto = screen.getByTestId("credito-de-ia").textContent ?? "";
    expect(texto).not.toContain("US$");
    expect(texto).not.toMatch(/Incluído no plano\s*R\$/);
    expect(screen.getByRole("button", { name: "Comprar" })).toBeTruthy();
  });

  it("histórico de quem já comprou continua visível, pelo valor pago", () => {
    render(
      <CreditoDeIa
        extrato={{
          ...BASE,
          motivoSemOferta: "sem_pacote",
          pacotes: [],
          historico: [
            { id: "h1", origem: "compra", status: "pago", preco_cents: 10000, tokens: null, pago_em: "2026-11-23T15:00:00Z", vence_em: "2027-01-01T00:00:00Z", criado_em: "2026-11-23T14:00:00Z" },
          ],
        }}
        fuso="America/Sao_Paulo"
      />,
    );
    expect(screen.getByTestId("credito-de-ia").textContent).toMatch(/R\$\s?100,00/);
    expect(screen.queryByRole("button", { name: "Comprar" })).toBeNull();
  });
  it("⭐ 9054: plano em tokens mostra os tokens do ciclo e os pacotes em tokens, nunca dinheiro do uso", () => {
    render(
      <CreditoDeIa
        extrato={{
          ...BASE,
          pacotes: [{ id: "p1", nome: "Recarga", preco_cents: 39000, tokens: 100_000_000 }],
          mes: { uso_do_plano_pct: 54, credito_restante_pct: null },
          tokens: { franquia: 250_000_000, usados: 135_788_444, credito: 0, restantes: 114_211_556, excedente: 0, para_no_limite: true, ciclo_desde: "2026-12-04T03:00:00Z" },
        }}
        fuso="America/Sao_Paulo"
      />,
    );
    expect(screen.getByTestId("tokens-usados").textContent).toMatch(/135\.788\.444/);
    expect(screen.getByTestId("tokens-restantes").textContent).toMatch(/114\.211\.556/);
    const texto = screen.getByTestId("credito-de-ia").textContent ?? "";
    expect(texto).toMatch(/100\.000\.000 tokens/);
    expect(texto).not.toContain("US$");
    expect(screen.queryByTestId("uso-do-plano")).toBeNull();
  });

  it("9067: plano que não para mostra o excedente e diz que nada é cobrado sozinho", () => {
    render(
      <CreditoDeIa
        extrato={{
          ...BASE,
          tokens: { franquia: 75_000_000, usados: 80_000_000, credito: 0, restantes: 0, excedente: 5_000_000, para_no_limite: false, ciclo_desde: "2026-12-04T03:00:00Z" },
        }}
        fuso={null}
      />,
    );
    expect(screen.getByTestId("tokens-excedente").textContent).toMatch(/5\.000\.000/);
    const texto = screen.getByTestId("credito-de-ia").textContent ?? "";
    expect(texto).toContain("nada é cobrado automaticamente");
    expect(texto).not.toContain("vão para a equipe");
  });

  it("9054: plano em tokens sem compra oferecida ainda mostra o uso do ciclo", () => {
    render(
      <CreditoDeIa
        extrato={{
          ...BASE,
          motivoSemOferta: "plano_sem_oferta",
          pacotes: [],
          tokens: { franquia: 250_000_000, usados: 10, credito: 0, restantes: 249_999_990, excedente: 0, para_no_limite: true, ciclo_desde: "2026-12-04T03:00:00Z" },
        }}
        fuso={null}
      />,
    );
    expect(screen.getByTestId("tokens-do-ciclo")).toBeTruthy();
  });
});
