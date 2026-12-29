import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchWahaMedia } from "@/lib/messaging/media/waha-source";
import { MediaTooLargeError } from "@/lib/messaging/media/types";

const WAHA_BASE = "http://localhost:3030";
const SESSAO = "org_1a2b3c4d";
const arquivo = (nome: string) => `${WAHA_BASE}/api/files/${SESSAO}/${nome}`;

describe("fetchWahaMedia", () => {
  beforeEach(() => {
    vi.stubEnv("WAHA_API_BASE_URL", WAHA_BASE);
    vi.stubEnv("WAHA_API_KEY", "hash123");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("baixa a mídia com X-Api-Key e retorna buffer + mime", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const media = await fetchWahaMedia(arquivo("abc.jpg"), null, SESSAO);
    expect(media.mime).toBe("image/jpeg");
    expect(media.buffer.byteLength).toBe(3);
    expect(fetchMock).toHaveBeenCalledWith(
      arquivo("abc.jpg"),
      expect.objectContaining({ headers: { "X-Api-Key": "hash123" }, redirect: "manual" }),
    );
  });

  it("troca o host anunciado pela base do WAHA e descarta a query", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new ArrayBuffer(2), { status: 200, headers: { "content-type": "image/jpeg" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await fetchWahaMedia(`http://outro.example.com/api/files/${SESSAO}/x.jpg?q=1`, null, SESSAO);
    expect(fetchMock).toHaveBeenCalledWith(arquivo("x.jpg"), expect.anything());
  });

  it.each([
    ["relativo", `/api/files/${SESSAO}/x.jpg`, "x.jpg"],
    ["com usuário e senha", `http://u:p@outro.example.com/api/files/${SESSAO}/x.jpg`, "x.jpg"],
    ["com o id da mensagem", `${WAHA_BASE}/api/files/${SESSAO}/false_5500000000000@c.us_3EB0AB.oga`, "false_5500000000000@c.us_3EB0AB.oga"],
    ["com lid", `${WAHA_BASE}/api/files/${SESSAO}/false_100000@lid_AC.jpeg`, "false_100000@lid_AC.jpeg"],
  ])("aceita endereço %s, sempre na base do WAHA", async (_caso, url, nome) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new ArrayBuffer(2), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchWahaMedia(url, "image/jpeg", SESSAO);
    expect(fetchMock).toHaveBeenCalledWith(arquivo(nome), expect.anything());
  });

  it.each([
    ["fora do diretório de arquivos", `${WAHA_BASE}/api/sessions/${SESSAO}/x.jpg`],
    ["sem a sessão no caminho", `${WAHA_BASE}/api/files/x.jpg`],
    ["de outra conexão", `${WAHA_BASE}/api/files/org_ffffffff/x.jpg`],
    ["fora do formato (1)", `${WAHA_BASE}//outro.example.com/api/files/${SESSAO}/x.jpg`],
    ["fora do formato (2)", `${WAHA_BASE}//outro.example.com/x.jpg`],
    ["que sobe de diretório", `${WAHA_BASE}/api/files/${SESSAO}/../../sessions`],
    ["que sobe de diretório, codificado", `${WAHA_BASE}/api/files/${SESSAO}/%2e%2e%2fsessions`],
    ["com barra invertida codificada", `${WAHA_BASE}/api/files/${SESSAO}/a%5cb.jpg`],
    ["com byte nulo", `${WAHA_BASE}/api/files/${SESSAO}/a%00.jpg`],
    ["com codificação inválida", `${WAHA_BASE}/api/files/${SESSAO}/%E0%A4%A.jpg`],
    ["com subpasta", `${WAHA_BASE}/api/files/${SESSAO}/sub/x.jpg`],
    ["sem nome de arquivo", `${WAHA_BASE}/api/files/${SESSAO}/`],
  ])("recusa endereço %s antes de sair do CRM", async (_caso, url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchWahaMedia(url, null, SESSAO)).rejects.toThrow("waha_media_untrusted_host");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recusa conexão cujo nome não cabe no formato do WAHA", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ruim = "a%2f..";
    await expect(
      fetchWahaMedia(`${WAHA_BASE}/api/files/${ruim}/x.jpg`, null, ruim),
    ).rejects.toThrow("waha_media_untrusted_host");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("não segue redirecionamento: 3xx é erro", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: "http://outro.example.com/" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchWahaMedia(arquivo("x.jpg"), null, SESSAO)).rejects.toThrow("waha_media_302");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reescreve a porta interna anunciada pelo WAHA p/ a base real", async () => {
    // WAHA anuncia localhost:3000 (porta interna do container); no host é 3030.
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(new ArrayBuffer(2), { status: 200, headers: { "content-type": "image/webp" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await fetchWahaMedia(`http://localhost:3000/api/files/${SESSAO}/sticker.webp`, null, SESSAO);
    expect(fetchMock).toHaveBeenCalledWith(arquivo("sticker.webp"), expect.anything());
  });

  it("propaga status HTTP de erro", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    await expect(fetchWahaMedia(arquivo("gone.jpg"), null, SESSAO)).rejects.toThrow(
      "waha_media_404",
    );
  });

  it("rejeita mídia acima de 50MB", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new ArrayBuffer(8), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(60 * 1024 * 1024) },
        }),
      ),
    );
    await expect(fetchWahaMedia(arquivo("big.mp4"), null, SESSAO)).rejects.toThrow(
      MediaTooLargeError,
    );
  });

  it("usa hintMime quando o content-type vem vazio", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(new ArrayBuffer(2), { status: 200 })),
    );
    const media = await fetchWahaMedia(arquivo("x"), "audio/ogg; codecs=opus", SESSAO);
    expect(media.mime).toBe("audio/ogg; codecs=opus");
  });

  it("mapeia mediaUrl malformada p/ waha_media_untrusted_host", async () => {
    await expect(fetchWahaMedia("not-a-url", null, SESSAO)).rejects.toThrow("waha_media_untrusted_host");
  });
});
