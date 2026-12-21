import { describe, expect, it, vi } from "vitest";

import { baixarUrl, caminhoDaOrganizacao, ErroDaMidia, mimeLimpo } from "./midia";
import { tipoDoMime } from "./regras";

const ORG = "11111111-1111-4111-8111-111111111111";

describe("mídia da agenda", () => {
  it("o tipo de postagem sai do mime", () => {
    expect(tipoDoMime("audio/ogg")).toBe("audio");
    expect(tipoDoMime("image/png")).toBe("imagem");
    expect(tipoDoMime("video/mp4")).toBe("video");
    expect(tipoDoMime("application/pdf")).toBe("documento");
  });

  it("o mime do cabeçalho perde parâmetros e lixo vira octet-stream", () => {
    expect(mimeLimpo("image/JPEG; charset=x")).toBe("image/jpeg");
    expect(mimeLimpo("nada")).toBe("application/octet-stream");
  });

  it("só aceita caminho da pasta da agenda da própria organização", () => {
    expect(caminhoDaOrganizacao(`${ORG}/agenda-grupos/a.jpg`, ORG)).toBe(true);
    expect(caminhoDaOrganizacao(`${ORG}/conversas/a.jpg`, ORG)).toBe(false);
    expect(caminhoDaOrganizacao(`${ORG}/agenda-grupos/../x/a.jpg`, ORG)).toBe(false);
    expect(caminhoDaOrganizacao(`outra/agenda-grupos/a.jpg`, ORG)).toBe(false);
  });

  it("baixar a URL passa pela guarda em cada redirecionamento", async () => {
    const guarda = vi.fn(async (u: string) => {
      if (u.includes("interno")) throw new Error("ssrf");
    });
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://interno/x" } }));
    await expect(baixarUrl("https://fora.com/a.pdf", { fetch: f as unknown as typeof fetch, guarda })).rejects.toBeInstanceOf(ErroDaMidia);
    expect(guarda).toHaveBeenCalledTimes(2);
  });

  it("baixa o arquivo e o mime", async () => {
    const f = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "application/pdf" } }));
    const r = await baixarUrl("https://fora.com/a.pdf", { fetch: f as unknown as typeof fetch, guarda: async () => {} });
    expect(r.mime).toBe("application/pdf");
    expect(r.bytes.byteLength).toBe(3);
  });
});
