/** Empresa em plano de tokens não vê preço nem custo da IA no cartão do Leitor (PC-106). */
import { describe, expect, it, vi } from "vitest";

const estado = vi.hoisted(() => ({ emTokens: false }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({ ok: true, user: { id: "u", idioma: "pt-BR" }, org: { orgId: "o", role: "admin" } })),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: async () => ({ data: false }) }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/dados/leitor/padrao", () => ({ lerPadraoDoLeitor: async () => null }));
vi.mock("@/lib/cobranca/so-tokens", () => ({ empresaVeIaSoEmTokens: async () => estado.emTokens }));
vi.mock("@/lib/dados/leitor/leitor-da-org", () => ({
  conferirEscolha: vi.fn(),
  dadosDoLeitor: async () => ({ config: { origem: "propria" }, modelos: [{ model_id: "m", precoEntrada: 200, precoSaida: 1000, custoPorMesCents: 4321 }] }),
}));
const { GET } = await import("@/app/api/v1/ai/leitor/route");
const ler = async () => ((await (await GET()).json()) as { data: { custoOculto: boolean; modelos: unknown[] } }).data;

describe("cartão do Leitor", () => {
  it("⭐ em tokens: sem preço e sem custo; em dólar: como antes", async () => {
    estado.emTokens = true;
    expect(await ler()).toMatchObject({ custoOculto: true, modelos: [{ model_id: "m", precoEntrada: null, precoSaida: null, custoPorMesCents: null }] });
    estado.emTokens = false;
    expect(await ler()).toMatchObject({ custoOculto: false, modelos: [{ custoPorMesCents: 4321 }] });
  });
});
