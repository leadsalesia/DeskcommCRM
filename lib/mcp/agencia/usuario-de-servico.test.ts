/** PC-087 · ajuste C: o usuário de serviço só anda com o selo interno. */
import { describe, expect, it } from "vitest";

import { ehUsuarioDeServico, seloConfere, seloInterno } from "./usuario-de-servico";

const SEGREDO = "s".repeat(40);

describe("usuário de serviço", () => {
  it("reconhece só o domínio .invalid da agência", () => {
    expect(ehUsuarioDeServico("claude@agencia-claude.invalid")).toBe(true);
    expect(ehUsuarioDeServico("  Claude@AGENCIA-CLAUDE.invalid ")).toBe(true);
    expect(ehUsuarioDeServico("claude@agencia-claude.invalid.com")).toBe(false);
    expect(ehUsuarioDeServico("joao@gmail.com")).toBe(false);
    expect(ehUsuarioDeServico(null)).toBe(false);
  });

  it("selo certo passa; errado, vazio ou sem segredo não", async () => {
    const selo = await seloInterno(SEGREDO);
    expect(selo).toMatch(/^[0-9a-f]{64}$/);
    expect(await seloConfere(selo, SEGREDO)).toBe(true);
    expect(await seloConfere("0".repeat(64), SEGREDO)).toBe(false);
    expect(await seloConfere(null, SEGREDO)).toBe(false);
    expect(await seloInterno("curto")).toBeNull();
    expect(await seloConfere(selo, "")).toBe(false);
  });
});
