/** PC-087 · ajuste C: o usuário de serviço só anda com o selo interno. */
import { describe, expect, it } from "vitest";

import { NOME_DO_COOKIE_DE_SESSAO as C } from "@/lib/supabase/nome-do-cookie-de-sessao";

import { ehUsuarioDeServico, emailDoCookieDeSessao, seloConfere, seloInterno } from "./usuario-de-servico";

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

describe("emailDoCookieDeSessao (antes das rotas públicas do proxy)", () => {
  const sessao = (email: string) => {
    const carga = Buffer.from(JSON.stringify({ email })).toString("base64url");
    return JSON.stringify({ access_token: `h.${carga}.s`, user: { email } });
  };
  const b64 = (t: string) => `base64-${Buffer.from(t).toString("base64url")}`;

  it("lê o e-mail do cookie inteiro", () => {
    expect(emailDoCookieDeSessao([{ name: C, value: b64(sessao("claude@agencia-claude.invalid")) }])).toBe(
      "claude@agencia-claude.invalid",
    );
  });
  it("lê o e-mail do cookie em pedaços, na ordem", () => {
    const v = b64(sessao("claude@agencia-claude.invalid"));
    const meio = Math.floor(v.length / 2);
    expect(
      emailDoCookieDeSessao([
        { name: `${C}.1`, value: v.slice(meio) },
        { name: `${C}.0`, value: v.slice(0, meio) },
      ]),
    ).toBe("claude@agencia-claude.invalid");
  });
  it("sem cookie ou cookie quebrado = null", () => {
    expect(emailDoCookieDeSessao([])).toBeNull();
    expect(emailDoCookieDeSessao([{ name: C, value: "base64-lixo" }])).toBeNull();
  });
});
